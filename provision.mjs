import { spawn } from 'node:child_process';
import { AutoDLError } from './autodl-api.mjs';
import { sshEnvironment, sshFailure, stderrTail } from './inference.mjs';

const PROVISION_TIMEOUT_MS = 90_000;

/**
 * 为指定模板生成纯静态、幂等的远端增量初始化脚本。
 * 仅在基于公开应用底座建机且未命中自有应用镜像时执行；
 * 后续若模板配置了自有社区应用 UUID，将自动跳过此步骤。
 */
export function bootstrapScriptFor(template) {
  const scriptId = template?.provision?.scriptId;
  if (!scriptId) return '';
  if (scriptId !== 'short-drama-5090-v1') {
    throw new AutoDLError('PROVISION_SCRIPT', '未知的模板初始化脚本标识：' + scriptId, 500);
  }
  const marker = template.provision.markerPath || '/root/.prismgate-template-short-drama-5090-v1';
  const port = Number.isInteger(template.provision.comfyPort) ? template.provision.comfyPort : 6006;
  const startCmd = template.provision.startCommand || 'bash /root/zealman-app/scripts/improved-autostart.sh';
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `MARKER=${JSON.stringify(marker)}`,
    'mkdir -p /root/our-workflows /root/ComfyUI/user/default/workflows/our-workflows',
    '# 1. 幂等修复 ComfyUI 0.50 移除 is_directml_enabled 导致 WanVideoWrapper 加载失败的问题',
    'python3 - <<\'PYEOF\'',
    'from pathlib import Path',
    'mm = Path("/root/ComfyUI/comfy/model_management.py")',
    'wan = Path("/root/ComfyUI/custom_nodes/ComfyUI-WanVideoWrapper")',
    'if mm.is_file() and wan.is_dir():',
    '    text = mm.read_text(encoding="utf-8", errors="ignore")',
    '    if "def is_directml_enabled" not in text:',
    '        mm.write_text(text.rstrip() + "\\n\\ndef is_directml_enabled():\\n    return False\\n", encoding="utf-8")',
    '        print("PATCHED_IS_DIRECTML")',
    'PYEOF',
    '# 2. 若 ComfyUI 端口未就绪则后台拉起，不阻塞 SSH 会话',
    `if ! curl -fsS --max-time 3 http://127.0.0.1:${port}/system_stats >/dev/null 2>&1; then`,
    `  if [ -f /root/zealman-app/scripts/improved-autostart.sh ]; then`,
    `    nohup ${startCmd} >/tmp/prismgate-autostart.log 2>&1 </dev/null &`,
    '  elif [ -f /root/ComfyUI/main.py ]; then',
    `    nohup python3 /root/ComfyUI/main.py --listen 0.0.0.0 --port ${port} >/tmp/prismgate-comfy.log 2>&1 </dev/null &`,
    '  fi',
    'fi',
    '# 3. 写入模板初始化标记',
    `printf '%s\\n' ${JSON.stringify(template.id + ':' + scriptId)} > "$MARKER"`,
    'echo "PRISMGATE_PROVISION_OK"',
  ].join('\n') + '\n';
}

/**
 * 通过 OpenSSH 执行模板内置的幂等初始化脚本（脚本经 stdin 送入 bash -s，禁止 shell: true 与命令行传密码）。
 */
export async function runSshProvision(row, template, signal, token) {
  const script = bootstrapScriptFor(template);
  if (!script) return { skipped: true, reason: 'no-script' };

  const { sshHost: host, sshPort: port, sshUser: user, sshPassword } = row;
  if (!/^[a-z0-9][a-z0-9.-]*\.(?:autodl\.com|autodl\.pro|seetacloud\.com)$/i.test(host) ||
      !/^[a-z_][a-z0-9_-]{0,31}$/i.test(user) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new AutoDLError('SSH_ADDRESS', '缺少可信的 AutoDL SSH 连接信息。');

  const env = sshEnvironment();
  const password = Boolean(sshPassword);
  if (password) Object.assign(env, {
    SSH_ASKPASS: process.execPath, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'prismgate',
    NODE_OPTIONS: '--import=' + new URL('./ssh-askpass.mjs', import.meta.url).href,
    ELECTRON_RUN_AS_NODE: '1', PRISMGATE_AUTODL_PASSWORD: sshPassword,
  });
  const auth = password
    ? ['-o', 'PreferredAuthentications=publickey,password']
    : ['-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=publickey'];
  const args = [
    '-F', 'none', '-T', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=15', '-o', 'NumberOfPasswordPrompts=1',
    ...auth, '-p', String(port), '--', user + '@' + host, 'bash -s',
  ];

  const timeoutSignal = AbortSignal.timeout(PROVISION_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const child = spawn('ssh', args, {
    shell: false, windowsHide: true, env, signal: combined, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stderr = stderrTail();
  let stdout = '';
  child.stdout.on('data', chunk => {
    if (stdout.length < 4096) stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', chunk => stderr.append(chunk));
  child.stdin.on('error', () => {});
  child.stdin.end(script);

  await new Promise((resolve, reject) => {
    child.once('error', () => {
      if (signal?.aborted) return reject(signal.reason);
      if (timeoutSignal.aborted) return reject(new AutoDLError('PROVISION_TIMEOUT', '模板环境初始化超时，请检查实例状态。', 504));
      reject(new AutoDLError('SSH', '无法启动 OpenSSH，请检查 ssh 是否可用。'));
    });
    child.once('close', code => {
      if (code === 0) return resolve();
      if (signal?.aborted) return reject(signal.reason);
      if (timeoutSignal.aborted) return reject(new AutoDLError('PROVISION_TIMEOUT', '模板环境初始化超时，请检查实例状态。', 504));
      const { label, hint } = sshFailure(code, stderr.read(), [sshPassword, token]);
      reject(new AutoDLError('PROVISION_FAILED', '模板环境初始化失败：' + hint + '（' + label + '）', 502));
    });
  });

  return {
    skipped: false,
    scriptId: template.provision.scriptId,
    markerPath: template.provision.markerPath,
    patchedDirectml: stdout.includes('PATCHED_IS_DIRECTML'),
  };
}
