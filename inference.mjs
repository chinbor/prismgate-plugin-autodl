import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { win32 } from 'node:path';
import { API, AutoDLError } from './autodl-api.mjs';

export function normalizeUrl(raw = API) {
  let url;
  try { url = new URL(raw || API); } catch { /* 统一报错，避免泄漏地址内凭据。 */ }
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
    throw new AutoDLError('INVALID_URL', '请使用不含凭据、参数的 HTTPS 地址或本机回环地址。', 400);
  if (url.hostname === new URL(API).hostname) {
    if (url.origin !== API || !/^\/(?:v1\/?)?$/.test(url.pathname))
      throw new AutoDLError('INVALID_URL', 'AutoDL 开发者接口请使用默认地址。', 400);
    return API;
  }
  return url.href.replace(/\/+$/, '');
}

export function inputs(recipe, body) {
  const value = body.prompt ?? body.input ?? body.messages?.at(-1)?.content;
  if (typeof value !== 'string' || !value.trim()) throw new AutoDLError('EMPTY_PROMPT', '缺少提示词。', 400);
  const prompt = value.trim();
  if (recipe.category === 'image')
    return { model: recipe.id, prompt, size: body.size || recipe.size, n: body.n ?? 1, response_format: body.response_format, image: body.image ?? body.image_url };
  return {
    model: recipe.id, prompt, duration: body.duration, aspect_ratio: body.aspect_ratio, size: body.size,
    image: body.image || body.image_url, audio: body.audio || body.audio_url,
  };
}

export function result(recipe, data) {
  const video = recipe.category === 'video';
  const key = video ? 'videos' : 'images';
  const mime = video ? 'video/mp4' : 'image/png';
  const items = [data.data, data[key], data.video, data].flat().filter(Boolean);
  const urls = new Set();
  for (const item of items) {
    let url = typeof item === 'string' ? item : item.url || item.video_url;
    if (!url && typeof item.b64_json === 'string' && item.b64_json)
      url = item.b64_json.startsWith('data:') ? item.b64_json : 'data:' + mime + ';base64,' + item.b64_json;
    if (typeof url === 'string' && (/^https?:\/\//i.test(url) || url.startsWith('data:' + recipe.category + '/'))) urls.add(url);
  }
  // 宿主 RPC 每帧限 64 MiB，媒体同时出现在 images/videos 和 data 两处。
  if ([...urls].reduce((total, url) => total + Buffer.byteLength(url), 0) > 30 * 1024 * 1024)
    throw new AutoDLError('MEDIA_SIZE', '媒体超过宿主传输上限，请降低分辨率、缩短时长或让服务返回 URL。');
  if (!urls.size) throw new AutoDLError('NO_MEDIA', '推理未返回媒体，请确认服务支持同步生成并检查模型日志。');
  return { status: 200, state: 'succeeded', body: {
    status: 'succeeded', [key]: [...urls], data: [...urls].map(url => ({ url })),
  } };
}

export async function httpInference(base, key, recipe, payload, signal) {
  const url = normalizeUrl(base);
  if (url === API) throw new AutoDLError('INVALID_URL', '推理服务不能指向开发者接口。', 400);
  const endpoint = url.replace(/\/v1$/i, '') + '/v1/' + recipe.category + 's/generations';
  const res = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
    body: JSON.stringify(payload), signal, redirect: 'error',
  });
  if (!res.ok) {
    const detail = [401, 403].includes(res.status) ? '请检查独立推理密钥。' : '请检查服务状态和接口路径。';
    throw new AutoDLError('HTTP_ERROR', '推理服务 HTTP ' + res.status + '，' + detail, res.status);
  }
  return result(recipe, await res.json());
}

const OFFICIAL_HF = 'https://huggingface.co';
const DEFAULT_HF_MIRROR = 'https://hf-mirror.com';
const STDERR_LIMIT = 8 * 1024;

export function normalizeHfMirror(value = DEFAULT_HF_MIRROR) {
  if (value === '') return OFFICIAL_HF;
  const hostname = typeof value === 'string' && /^https:\/\/([a-z0-9.-]+)\/?$/i.exec(value)?.[1];
  const labels = hostname ? hostname.split('.') : [];
  if (!hostname || hostname.length > 253 || labels.length < 2 || !/^[a-z]/i.test(labels.at(-1)) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))
    throw new AutoDLError('CONFIG', 'Hugging Face 镜像必须是 HTTPS 域名，不能包含端口、路径、凭据或参数。', 400);
  return 'https://' + hostname.toLowerCase();
}

export function stderrTail() {
  const buffer = Buffer.alloc(STDERR_LIMIT);
  let offset = 0;
  let length = 0;
  return {
    append(chunk) {
      const tail = chunk.subarray(-STDERR_LIMIT);
      const first = Math.min(tail.length, STDERR_LIMIT - offset);
      tail.copy(buffer, offset, 0, first);
      tail.copy(buffer, 0, first);
      offset = (offset + tail.length) % STDERR_LIMIT;
      length = Math.min(length + tail.length, STDERR_LIMIT);
    },
    read() {
      if (length < STDERR_LIMIT) return buffer.toString('utf8', 0, length);
      return Buffer.concat([buffer.subarray(offset), buffer.subarray(0, offset)]).toString('utf8');
    },
  };
}

const knownModule = /\bNo module named ['"](torch|diffusers|transformers|accelerate|sentencepiece|PIL|imageio|prismgate_h3)['"]/i;
const diagnosticPatterns = [
  [/\bModuleNotFoundError\b/i, 'ModuleNotFoundError', '云端缺少 Python 模块，请检查镜像依赖。'],
  [/\b(?:CUDA out of memory|OutOfMemoryError)\b/i, 'CUDA out of memory', '云端 GPU 显存不足，请降低分辨率或缩短视频时长。'],
  [/\bPermission denied\b/i, 'Permission denied', '权限不足，请检查 SSH 登录权限或云端文件权限。'],
  [/\b(?:GatedRepoError|401\s+(?:Client Error|Unauthorized)|HTTP(?:\/\d(?:\.\d)?)?\s+401|401.+for url)\b/i, 'GatedRepoError / HTTP 401', '模型下载鉴权失败，请检查 Hugging Face 模型许可和镜像内凭据。'],
  [/\b(?:Connection|Operation) timed out\b/i, 'Connection timed out', 'SSH 连接超时，请检查实例状态和网络。'],
  [/\b(?:Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED)\b/i, 'Host key verification failed', 'SSH 主机指纹校验失败，请核对实例指纹。'],
  [/\bConnection refused\b/i, 'Connection refused', 'SSH 连接被拒绝，请检查实例 SSH 服务。'],
  [/\b(?:ImportError|FileNotFoundError|ValueError|RuntimeError|TypeError|OSError)\s*:/i, null, '云端 Python 执行失败，请检查镜像依赖与配方参数。'],
];

export function sshFailure(code, stderr, secrets = []) {
  // 只输出识别得到的报错类型。路径、URL、命令、鉴权头和未知格式的凭据均不进入日志。
  for (const secret of secrets.filter(Boolean)) stderr = stderr.replaceAll(secret, '[已脱敏]');
  const lines = stderr
    .replace(/-----BEGIN [^-\r\n]+PRIVATE KEY-----[\s\S]*/gi, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .split(/[\r\n]+/).reverse();
  let fallback;
  for (const line of lines) {
    for (const [pattern, label, hint] of diagnosticPatterns) {
      const match = pattern.exec(line);
      if (match && label) {
        const module = label === 'ModuleNotFoundError' && knownModule.exec(line)?.[1];
        return { label: module ? label + ': ' + module : label, hint };
      }
      if (match && !fallback) fallback = { label: match[0].slice(0, -1).trim(), hint };
    }
  }
  return fallback || (code === 255
    ? { label: 'SSH', hint: 'SSH 连接失败，请核对主机指纹和登录权限。' }
    : { label: 'Python', hint: '云端推理失败，请检查镜像依赖、模型权限和显存。' });
}

export function sshEnvironment(source = process.env, platform = process.platform) {
  // Windows 的 Node Worker 区分环境变量大小写，OpenSSH 则需要 Windows 系统目录。
  const windows = platform === 'win32';
  const allowed = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SSH_AUTH_SOCK', 'TEMP', 'TMP', 'PROGRAMDATA'];
  const entries = windows ? Object.fromEntries(Object.entries(source).map(([key, value]) => [key.toUpperCase(), value])) : source;
  const env = {};
  for (const name of allowed) {
    const value = entries[windows ? name.toUpperCase() : name];
    if (value) env[name] = value;
  }
  if (windows) {
    const drive = entries.SYSTEMDRIVE || 'C:';
    env.SystemRoot ||= entries.WINDIR || win32.join(drive + '\\', 'Windows');
    env.PROGRAMDATA ||= win32.join(win32.parse(env.SystemRoot).root, 'ProgramData');
    env.USERPROFILE ||= homedir();
    env.PATH ||= win32.join(env.SystemRoot, 'System32', 'OpenSSH');
  }
  return env;
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function withSshTunnel(row, config, signal, token, action) {
  const { sshHost: host, sshPort: port, sshUser: user, sshPassword } = row;
  if (!/^[a-z0-9][a-z0-9.-]*\.(?:autodl\.com|autodl\.pro|seetacloud\.com)$/i.test(host) ||
      !/^[a-z_][a-z0-9_-]{0,31}$/i.test(user) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new AutoDLError('SSH_ADDRESS', '缺少可信的 AutoDL SSH 连接信息。');
  const local = await reservePort();
  signal.throwIfAborted();
  const env = sshEnvironment();
  const password = sshPassword && config.keyOnly !== true;
  if (password) Object.assign(env, {
    SSH_ASKPASS: process.execPath, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'prismgate',
    NODE_OPTIONS: '--import=' + new URL('./ssh-askpass.mjs', import.meta.url).href,
    ELECTRON_RUN_AS_NODE: '1', PRISMGATE_AUTODL_PASSWORD: sshPassword,
  });
  const auth = password ? ['-o', 'PreferredAuthentications=publickey,password']
    : ['-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=publickey'];
  const args = ['-F', 'none', '-T', '-N', '-v', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=12', '-o', 'ExitOnForwardFailure=yes', '-o', 'NumberOfPasswordPrompts=1',
    ...auth, '-L', '127.0.0.1:' + local + ':127.0.0.1:8188', '-p', String(port), '--', user + '@' + host];
  const child = spawn('ssh', args, { shell: false, windowsHide: true, env, signal, stdio: ['ignore', 'ignore', 'pipe'] });
  const stderr = stderrTail();
  const tunnel = new AbortController();
  try {
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new AutoDLError('SSH_CONNECT', 'SSH 转发启动超时。')), 16000);
      child.stderr.on('data', chunk => {
        stderr.append(chunk);
        const lines = stderr.read();
        // OpenSSH 的此日志出现在 bind 之前；等待转发 channel 创建成功。
        if (lines.includes('new port-listener [port listener]')) finish();
      });
      child.on('error', () => {
        const error = signal.aborted ? signal.reason : new AutoDLError('SSH', '无法启动 OpenSSH，请检查 ssh 是否可用。');
        tunnel.abort(error);
        finish(error);
      });
      child.on('close', code => {
        if (tunnel.signal.aborted) return;
        const { label, hint } = sshFailure(code, stderr.read(), [sshPassword, token, config.inferenceKey]);
        const detail = hint + '（' + label + '）';
        const error = new AutoDLError('SSH_CONNECT', detail);
        tunnel.abort(error);
        if (!signal.aborted) console.error('AutoDL SSH 异常（退出码 ' + code + '）：' + detail);
        finish(signal.aborted ? signal.reason : error);
      });
    });
    return await action({ url: 'http://127.0.0.1:' + local }, AbortSignal.any([signal, tunnel.signal]));
  } finally {
    tunnel.abort();
    child.kill();
  }
}
