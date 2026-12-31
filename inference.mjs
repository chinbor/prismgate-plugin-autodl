import { spawn } from 'node:child_process';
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
    return { model: recipe.id, prompt, size: body.size || recipe.size, n: body.n ?? 1, response_format: body.response_format };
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

// 提示词等数据编码为单行，永远不会成为 Python 语句或 SSH 命令参数。
export const python = String.raw`
import os, json, base64, io, contextlib, tempfile
cache = "/root/autodl-tmp/prismgate-cache"
os.makedirs(cache, exist_ok=True)
os.environ.update(HF_HOME=cache, HF_HUB_CACHE=cache+"/hub", TORCH_HOME=cache+"/torch")
job = json.loads(base64.b64decode("JOB_BASE64"))
r, p = job["recipe"], job["payload"]
with contextlib.redirect_stdout(__import__("sys").stderr):
    if r.get("adapter") == "prismgate_h3":
        from prismgate_h3 import generate
        media = generate(p, cache_dir=cache, quantization=job["quantization"])
        if not isinstance(media, bytes) or not media:
            raise ValueError("expected MP4 bytes")
    else:
        import torch
        from diffusers import DiffusionPipeline
        from diffusers.utils import export_to_video
        video = r["category"] == "video"
        w, h = map(int, (p.get("size") or r["size"]).split("x"))
        if not (128 <= w <= 1536 and 128 <= h <= 1536 and w % 8 == h % 8 == 0):
            raise ValueError("unsupported size")
        dtype = torch.float16 if r["id"] == "sdxl-turbo" else torch.bfloat16
        pipe = DiffusionPipeline.from_pretrained(r["repo"], torch_dtype=dtype, cache_dir=cache+"/hub")
        pipe.enable_model_cpu_offload()
        args = dict(prompt=p["prompt"], width=w, height=h, num_inference_steps=r["steps"], guidance_scale=r["guidance"])
        if video:
            fps, stride = r["fps"], r["frameStride"]
            args["num_frames"] = int(float(p.get("duration") or 3)*fps / stride)*stride + 1
            if not 1 < args["num_frames"] <= 161:
                raise ValueError("unsupported duration")
            frames = pipe(**args).frames[0]
            with tempfile.TemporaryDirectory(dir=cache) as tmp:
                path = export_to_video(frames, os.path.join(tmp, "out.mp4"), fps=fps)
                with open(path, "rb") as f:
                    media = f.read()
        else:
            out = io.BytesIO()
            pipe(**args).images[0].save(out, format="PNG")
            media = out.getvalue()
print(json.dumps({"b64_json": base64.b64encode(media).decode("ascii")}))
`;

export function sshInference(row, recipe, payload, config, signal) {
  const { sshHost: host, sshPort: port, sshUser: user, sshPassword } = row;
  if (!/^[a-z0-9][a-z0-9.-]*\.(?:autodl\.com|autodl\.pro|seetacloud\.com)$/i.test(host) ||
      !/^[a-z_][a-z0-9_-]{0,31}$/i.test(user) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new AutoDLError('SSH_ADDRESS', '缺少可信的 AutoDL SSH 连接信息。');
  const quantization = config.quantization || 'GGUF';
  if (recipe.quantization && !recipe.quantization.includes(quantization))
    throw new AutoDLError('CONFIG', 'H3 仅支持 INT8 或 GGUF。', 400);
  const job = Buffer.from(JSON.stringify({ recipe, payload, quantization })).toString('base64');
  const env = {};
  for (const name of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SSH_AUTH_SOCK', 'TEMP', 'TMP'])
    if (process.env[name]) env[name] = process.env[name];
  const password = sshPassword && config.keyOnly !== true;
  if (password) Object.assign(env, {
    SSH_ASKPASS: process.execPath, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'prismgate',
    NODE_OPTIONS: '--import=' + new URL('./ssh-askpass.mjs', import.meta.url).href,
    ELECTRON_RUN_AS_NODE: '1', PRISMGATE_AUTODL_PASSWORD: sshPassword,
  });
  const args = ['-F', 'none', '-T', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=12',
    '-o', 'NumberOfPasswordPrompts=1', '-o', password ? 'PreferredAuthentications=publickey,password' : 'BatchMode=yes',
    '-p', String(port), '--', user + '@' + host, 'python3', '-'];
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { shell: false, windowsHide: true, env, signal });
    const chunks = [];
    let bytes = 0;
    child.stderr.resume();
    child.stdin.on('error', () => {}); // SSH 提前退出时由 close 返回状态。
    child.on('error', () => reject(new AutoDLError('SSH', '无法启动 OpenSSH，请检查 ssh 是否可用。')));
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 31 * 1024 * 1024) {
        child.kill();
        reject(new AutoDLError('MEDIA_SIZE', 'SSH 返回内容超过 31 MiB。'));
      } else chunks.push(chunk);
    });
    child.on('close', code => {
      if (code === 255) return reject(new AutoDLError('SSH_CONNECT', 'SSH 连接失败，请核对主机指纹和登录权限。'));
      if (code !== 0) return reject(new AutoDLError('PYTHON', '云端推理失败，请检查镜像依赖、模型权限和显存。'));
      try { resolve(result(recipe, JSON.parse(Buffer.concat(chunks).toString()))); }
      catch (err) { reject(err instanceof AutoDLError ? err : new AutoDLError('NO_MEDIA', 'SSH 未返回有效的媒体结果。')); }
    });
    child.stdin.end(python.replace('JOB_BASE64', job));
  });
}
