import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const DEFAULT_TIMEOUT_MS = 4000;
const CACHE_TTL_MS = 30_000;

let cached = null;
let customProbe = null;

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
}

export function detectCli(command, args = ['--version'], timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise(resolveResult => {
    execFile(command, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      const output = firstLine(stdout) || firstLine(stderr);
      if (err) {
        const missing = err.code === 'ENOENT';
        resolveResult({
          ok: false,
          name: command,
          version: null,
          missing,
          error: missing ? `未找到命令 ${command}` : (output || err.message || `执行 ${command} 失败`),
        });
        return;
      }
      resolveResult({
        ok: true,
        name: command,
        version: output || command,
        missing: false,
        error: null,
      });
    });
  });
}

export function setEnvProbe(fn) {
  customProbe = typeof fn === 'function' ? fn : null;
  cached = null;
}

export function resetEnvCache() {
  cached = null;
}

export async function checkLocalEnvironment({ force = false, probe } = {}) {
  const runner = probe || customProbe || detectCli;
  if (!force && !probe && cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
    return cached;
  }
  const [ssh, node] = await Promise.all([
    runner('ssh', ['-V']),
    runner('node', ['-v']),
  ]);
  const result = {
    ok: Boolean(ssh?.ok),
    checkedAt: Date.now(),
    ssh: {
      required: true,
      ok: Boolean(ssh?.ok),
      name: 'ssh',
      label: 'OpenSSH 客户端',
      version: ssh?.version || null,
      error: ssh?.ok ? null : (ssh?.error || '未检测到 OpenSSH 客户端'),
      hint: 'Windows 可在「设置 → 系统 → 可选功能」安装 OpenSSH 客户端；macOS/Linux 请安装 openssh-client。',
    },
    node: {
      required: false,
      ok: Boolean(node?.ok),
      name: 'node',
      label: 'Node.js（可选）',
      version: node?.version || null,
      embeddedVersion: process.versions.node,
      error: node?.ok ? null : (node?.error || null),
      hint: 'PrismGate 内置运行时已可直接驱动断线关机守护；仅独立调试时需要全局 Node.js。',
    },
    summary: ssh?.ok
      ? `OpenSSH 就绪（${ssh.version || 'ssh'}）`
      : '未检测到 OpenSSH（ssh），无法建立 6006 隧道与初始化实例',
  };
  if (!probe) cached = result;
  return result;
}

export function formatEnvironmentNote(env) {
  if (!env) return '';
  if (env.ssh?.ok) {
    return '环境：SSH 就绪（' + (env.ssh.version || 'OpenSSH') + '）';
  }
  return '⚠️ 环境缺失：未检测到 OpenSSH（ssh），无法建立 6006 隧道，请先安装 OpenSSH 客户端';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = await checkLocalEnvironment({ force: true });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
