import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { API, AutoDLError } from './autodl-api.mjs';
import { normalizeUrl, result } from './inference.mjs';
import { referenceNode, workflow } from './comfy-workflows.mjs';

const MiB = 1024 * 1024;
const MAX_OUTPUT = 22 * MiB;
const MAX_OBJECT_INFO = 24 * MiB;
const safeId = /^[A-Za-z0-9_-]{1,128}$/;
const failure = (code, message, status) => new AutoDLError('COMFY_' + code, message, status);

export async function comfyRequest(endpoint, path, signal, options = {}) {
  const url = normalizeUrl(endpoint.url);
  if (url === API) throw failure('ENDPOINT', 'ComfyUI 地址不能使用开发者接口。', 400);
  try {
    const res = await fetch(url + path, {
      ...options, headers: { ...options.headers, ...(endpoint.key && { Authorization: 'Bearer ' + endpoint.key }) },
      signal, redirect: 'error',
    });
    return res;
  } catch {
    signal.throwIfAborted();
    throw failure('NETWORK', '无法连接常驻 ComfyUI，请检查实例内服务和连接方式。', 503);
  }
}

async function bounded(res, limit) {
  const chunks = [];
  let bytes = 0;
  const reader = res.body?.getReader();
  if (!reader) throw failure('RESPONSE', 'ComfyUI 响应缺少数据。');
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new AutoDLError('MEDIA_SIZE', 'ComfyUI 响应超过宿主传输上限。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function requireOk(res, message) {
  if (res.ok) return;
  void res.body?.cancel().catch(() => {});
  throw failure('HTTP', message + '（HTTP ' + res.status + '）。', res.status >= 500 ? 503 : 502);
}

async function json(res, limit = 8 * MiB) {
  try { return JSON.parse(await bounded(res, limit)); }
  catch { throw failure('RESPONSE', 'ComfyUI 返回了无法读取的任务数据。'); }
}

export async function probeComfy(endpoint, signal) {
  const res = await comfyRequest(endpoint, '/system_stats', signal);
  if ([404, 405].includes(res.status)) {
    await res.body?.cancel();
    return false;
  }
  requireOk(res, '无法读取 ComfyUI 系统状态');
  await res.body?.cancel();
  return true;
}

export async function readObjectInfo(endpoint, signal) {
  const res = await comfyRequest(endpoint, '/object_info', signal);
  requireOk(res, '无法读取 ComfyUI 节点清单');
  const data = await json(res, MAX_OBJECT_INFO);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw failure('RESPONSE', 'ComfyUI 节点清单格式无效。');
  }
  return data;
}

function dataBody(input, kind) {
  const value = typeof input === 'object' && input ? input.url ?? input.data_url ?? input.name : input;
  if (typeof value === 'string') {
    const data = /^data:((?:image|audio)\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value);
    if (data && data[1].toLowerCase().startsWith(kind + '/') && data[2].length <= 16 * MiB) {
      const ext = {
        'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
        'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
        'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/flac': 'flac',
        'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
      }[data[1].toLowerCase()];
      if (ext) return { bytes: Buffer.from(data[2], 'base64'), mime: data[1].toLowerCase(), ext };
    }
    if (value.length <= 512 && /^[\p{L}\p{N}_. ()/-]+\.[a-z0-9]{2,5}$/iu.test(value) &&
        !value.split('/').some(part => !part || part === '.' || part === '..')) return { name: value };
  }
  throw failure('INPUT', '请提供 ComfyUI 已上传的' + (kind === 'image' ? '图片' : '音频') +
    '文件名，或不超过 12 MiB 的受支持 data URL。', 400);
}

async function upload(endpoint, media, signal) {
  if (media.name) return media.name;
  const form = new FormData();
  form.append('image', new Blob([media.bytes], { type: media.mime }), randomUUID() + '.' + media.ext);
  form.append('type', 'input');
  form.append('overwrite', 'false');
  const res = await comfyRequest(endpoint, '/upload/image', signal, { method: 'POST', body: form });
  requireOk(res, '无法上传参考媒体');
  const { name, subfolder } = await json(res);
  const file = dataBody(subfolder ? subfolder + '/' + name : name, 'image').name;
  if (!file) throw failure('RESPONSE', 'ComfyUI 未返回有效的上传文件名。');
  return file;
}

export function comfyMedia(payload) {
  return {
    image: dataBody(payload.image, 'image'),
    audio: payload.audio != null && dataBody(payload.audio, 'audio'),
    last: payload.last != null && dataBody(payload.last, 'image'),
  };
}

export async function submitComfy(endpoint, recipe, payload, quantization, signal, media = comfyMedia(payload)) {
  const { image, audio, last } = media;
  let referenceInfo;
  if (recipe.id === 'minimax-h3-ref2va') {
    const res = await comfyRequest(endpoint, '/object_info/' + referenceNode, signal);
    requireOk(res, '无法读取 MiniMax H3 节点定义');
    referenceInfo = (await json(res))[referenceNode];
  }
  const graph = workflow(recipe, {
    ...payload, image: await upload(endpoint, image, signal),
    audio: audio && await upload(endpoint, audio, signal),
    last: last && await upload(endpoint, last, signal),
  }, quantization, referenceInfo);
  const headers = { 'Content-Type': 'application/json' };
  const free = await comfyRequest(endpoint, '/free', signal, {
    method: 'POST', headers, body: JSON.stringify({ unload_models: true, free_memory: true }),
  });
  requireOk(free, '无法释放 ComfyUI 显存');
  await free.body?.cancel();
  try {
    const res = await comfyRequest(endpoint, '/prompt', signal, {
      method: 'POST', headers, body: JSON.stringify({ prompt: graph }),
    });
    requireOk(res, 'ComfyUI 拒绝工作流，请检查模型文件和节点版本');
    const { prompt_id: id } = await json(res);
    if (typeof id !== 'string' || !safeId.test(id)) throw failure('RESPONSE', 'ComfyUI 未返回有效任务 ID。');
    return id;
  } catch (err) {
    // 响应丢失时远程仍可能已受理，标记为结果未知且禁止换号重放。
    const uncertain = err instanceof AutoDLError ? err : failure('SUBMIT', 'ComfyUI 提交结果未确认。');
    uncertain.retryable = false;
    uncertain.state = 'unknown';
    throw uncertain;
  }
}

export async function readComfy(endpoint, recipe, id, signal) {
  const res = await comfyRequest(endpoint, '/history/' + id, signal);
  requireOk(res, '无法读取 ComfyUI 任务状态');
  const history = (await json(res))[id];
  if (!history) return null;
  if (history.status?.status_str === 'error' || history.status?.messages?.some(event =>
    ['execution_error', 'execution_interrupted'].includes(event?.[0])))
    throw failure('EXECUTION', 'ComfyUI 任务执行失败，请在实例日志中检查节点、权重和显存。');
  if (history.status?.completed !== true) return null;

  const video = recipe.category === 'video';
  const fields = video ? ['videos', 'gifs', 'images'] : ['images'];
  const ext = video ? /\.mp4$/i : /\.(?:png|jpe?g|webp)$/i;
  const files = Object.values(history.outputs || {}).flatMap(output => fields.flatMap(field =>
    Array.isArray(output?.[field]) ? output[field] : []));
  const candidates = files.filter(item => item?.type === 'output' && typeof item.filename === 'string' && ext.test(item.filename));
  const file = (video && candidates.find(item => /-audio\.mp4$/i.test(item.filename))) || candidates[0];
  if (!file) throw failure('OUTPUT', 'ComfyUI 已结束，但未返回预期的媒体文件。');
  const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder || '', type: 'output' });
  const data = await comfyRequest(endpoint, '/view?' + query, signal);
  requireOk(data, '无法下载 ComfyUI 输出');
  const mime = video
    ? 'video/mp4'
    : /\.jpe?g$/i.test(file.filename)
      ? 'image/jpeg'
      : /\.webp$/i.test(file.filename)
        ? 'image/webp'
        : 'image/png';
  const b64 = (await bounded(data, MAX_OUTPUT)).toString('base64');
  return result(recipe, { b64_json: 'data:' + mime + ';base64,' + b64 });
}

export async function waitComfy(endpoint, recipe, id, signal) {
  while (true) {
    const output = await readComfy(endpoint, recipe, id, signal);
    if (output) return output;
    await delay(800, undefined, { signal });
  }
}
