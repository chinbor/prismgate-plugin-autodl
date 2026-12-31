/**
 * AutoDL 云算力独立社区代码插件（protocolVersion: 1，纯 Node，零外部 npm 依赖）。
 *
 * 通过 PrismGate 标准的 web+api-key 账号配置接入用户自有的 AutoDL GPU 实例
 * （兼容 OpenAI /v1/images/generations 与 /v1/videos/generations 接口）。
 */
const WEB_URL = 'https://www.autodl.com/';

const AUTODL_MODELS = [
  {
    id: 'flux-dev',
    category: 'image',
    title: 'FLUX.1-dev 生图',
    input: '提示词 / 尺寸',
    computeTier: 'RTX 4090',
    timeoutSeconds: 180,
    samplePrompt: '一座悬浮在云海之上的未来科技棱镜建筑，黄昏金色逆光，电影级摄影细节',
  },
  {
    id: 'flux-schnell',
    category: 'image',
    title: 'FLUX.1-schnell 极速生图',
    input: '提示词 / 尺寸',
    computeTier: 'RTX 3090 / 4090',
    timeoutSeconds: 90,
    samplePrompt: '极简赛博蓝玻璃立方体静置在深色磨砂桌面，霓虹反光，高清渲染',
  },
  {
    id: 'sdxl-turbo',
    category: 'image',
    title: 'SDXL Turbo 快速出图',
    input: '提示词',
    computeTier: 'RTX 3090',
    timeoutSeconds: 90,
    samplePrompt: '雨夜东京街头倒映霓虹灯光的复古咖啡馆，胶片质感',
  },
  {
    id: 'minimax-h3-quant',
    category: 'video',
    title: 'MiniMax-H3 量化版生视频',
    input: '提示词 / 首帧参考图（INT8 / FP8 / GGUF 量化可部署）',
    computeTier: 'RTX 4090 / L40S / A100',
    timeoutSeconds: 480,
    samplePrompt: '清晨阳光穿透森林薄雾，一只红狐狸在苔藓小径上轻快回头张望，电影级自然运镜',
  },
  {
    id: 'wan2.1-t2v',
    category: 'video',
    title: 'Wan2.1 文生视频',
    input: '提示词 / 时长',
    computeTier: 'RTX 4090 / A100',
    timeoutSeconds: 300,
    samplePrompt: '日落时分金色海浪缓缓拍打礁石，镜头平稳推进，电影级光影',
  },
  {
    id: 'ltx-video',
    category: 'video',
    title: 'LTX-Video 轻量生视频',
    input: '提示词 / 参考图',
    computeTier: 'RTX 3090 / 4090',
    timeoutSeconds: 240,
    samplePrompt: '桌面上的透明玻璃棱镜缓慢旋转，折射出一道柔和的彩虹光斑',
  },
];

function apiBaseFromAccountUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return '';
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (/\/v\d+$/i.test(pathname)) return parsed.origin + pathname;
  return parsed.origin + pathname + '/v1';
}

function readAccountsRaw(ctx, id = 'autodl') {
  const rows = ctx?.store?.read?.('ext-accounts/' + id);
  return Array.isArray(rows) ? rows : [];
}

function pickEnabledAccount(ctx, accountId) {
  const rows = readAccountsRaw(ctx, ctx?.manifest?.id || 'autodl').filter(
    (a) => a && a.enabled !== false && typeof a.baseUrl === 'string' && a.baseUrl.trim(),
  );
  if (accountId) {
    const exact = rows.find((a) => a.id === accountId);
    if (exact) return exact;
  }
  return rows[0] || null;
}

function extractPrompt(body = {}) {
  const direct = body?.prompt ?? body?.input;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const last = Array.isArray(body?.messages) ? body.messages.at(-1)?.content : '';
  if (typeof last === 'string') return last.trim();
  return '';
}

function extractErrorDetail(payload, fallbackText = '') {
  if (typeof payload === 'string' && payload.trim()) return payload.trim().slice(0, 300);
  const msg = payload?.error?.message || payload?.error || payload?.detail || payload?.message || '';
  if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 300);
  return String(fallbackText || '').trim().slice(0, 300);
}

function formatHttpError(status, detail, endpointUrl) {
  const suffix = detail ? `（上游返回：${detail}）` : '';
  if (status === 401 || status === 403) {
    return `AutoDL 实例鉴权失败（HTTP ${status}）：请检查 API Key 是否正确或已过期。${suffix}`;
  }
  if (status === 404) {
    return `AutoDL 实例未找到推理接口（HTTP 404：${endpointUrl}）：请确认服务地址指向 OpenAI 兼容网关，且已提供对应生图/生视频路由。${suffix}`;
  }
  if (status === 429) {
    return `AutoDL 实例请求过于频繁或排队已满（HTTP 429），请稍后重试。${suffix}`;
  }
  if (status === 502 || status === 503 || status === 504) {
    return `AutoDL 代理网关已连通，但实例内推理服务未启动、已宕机或响应超时（HTTP ${status}）：请确认实例运行中并检查服务日志。${suffix}`;
  }
  if (status >= 500) {
    return `AutoDL 实例服务内部异常（HTTP ${status}）：请登录实例检查显存与推理进程日志。${suffix}`;
  }
  return `AutoDL 请求失败（HTTP ${status}）。${suffix}`;
}

function formatNetworkError(err, endpointUrl, timeoutSeconds) {
  const name = err?.name || '';
  const code = err?.cause?.code || err?.code || '';
  const msg = String(err?.message || err || '');
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(msg)) {
    return {
      status: 504,
      code: 'AUTODL_TIMEOUT',
      error: `AutoDL 实例推理超时（超过 ${timeoutSeconds}s）：${endpointUrl}。请检查 GPU 是否繁忙、模型权重是否首次加载，或稍后重试。`,
    };
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(msg)
  ) {
    return {
      status: 502,
      code: 'AUTODL_UNREACHABLE',
      error: `无法连接 AutoDL 实例（${endpointUrl}）：请检查实例是否已开机、自定义服务代理地址与端口是否正确，以及服务进程是否已启动。${code ? ` [${code}]` : ''}`,
    };
  }
  return {
    status: 502,
    code: 'AUTODL_NETWORK_ERROR',
    error: `访问 AutoDL 实例失败：${msg || '未知网络错误'}`,
  };
}

function normalizeImageOutputs(payload = {}) {
  const out = [];
  const pushItem = (item) => {
    if (!item) return;
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
      return;
    }
    if (typeof item.url === 'string' && item.url.trim()) {
      out.push(item.url.trim());
      return;
    }
    if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
      const b64 = item.b64_json.trim();
      out.push(b64.startsWith('data:') ? b64 : `data:image/png;base64,${b64}`);
    }
  };
  if (Array.isArray(payload.data)) payload.data.forEach(pushItem);
  if (Array.isArray(payload.images)) payload.images.forEach(pushItem);
  if (!out.length && (payload.url || payload.b64_json)) pushItem(payload);
  return [...new Set(out)];
}

function normalizeVideoOutputs(payload = {}) {
  const out = [];
  const pushItem = (item) => {
    if (!item) return;
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
      return;
    }
    if (typeof item.url === 'string' && item.url.trim()) {
      out.push(item.url.trim());
      return;
    }
    if (typeof item.video_url === 'string' && item.video_url.trim()) {
      out.push(item.video_url.trim());
      return;
    }
    if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
      const b64 = item.b64_json.trim();
      out.push(b64.startsWith('data:') ? b64 : `data:video/mp4;base64,${b64}`);
    }
  };
  if (Array.isArray(payload.data)) payload.data.forEach(pushItem);
  if (Array.isArray(payload.videos)) payload.videos.forEach(pushItem);
  if (payload.video) pushItem(payload.video);
  if (!out.length && (payload.url || payload.video_url || payload.b64_json)) pushItem(payload);
  return [...new Set(out)];
}

const guides = () => [
  {
    id: 'autodl-instance-setup',
    title: '如何接入 AutoDL 云端 GPU 实例',
    description:
      '在 AutoDL 控制台启动 GPU 实例并部署兼容 /v1/images/generations 或 /v1/videos/generations 的推理服务后，将自定义服务 HTTPS 地址与 API Key 填入「配置 API Key 账号」。',
    url: WEB_URL,
    urlLabel: '打开 AutoDL 控制台',
  },
];

export default ({ webProvider }) => {
  const base = webProvider({
    id: 'autodl',
    webUrl: WEB_URL,
    defaultUrl: '',
    guides,
    accountInfoNote: 'AutoDL 按实例开机时长独立计费',
  });

  return {
    ...base,
    guides,
    async isRunning(ctx) {
      return !ctx?.store?.read?.('stopped') && Boolean(pickEnabledAccount(ctx));
    },
    async status(ctx) {
      const state = await base.status(ctx);
      return {
        ...state,
        id: ctx?.manifest?.service || 'autodl',
        webUrl: WEB_URL,
        defaultUrl: '',
        accountDriver: ctx?.manifest?.accountDriver || 'web+api-key',
        running: await this.isRunning(ctx),
        guides: guides(ctx),
      };
    },
    async accounts(ctx, op, args = {}) {
      if (op === 'addAccount') {
        return base.accounts(ctx, 'login', args);
      }
      return base.accounts(ctx, op, args);
    },
    async models(ctx, args = {}) {
      const account = pickEnabledAccount(ctx, args.accountId);
      const running = !ctx?.store?.read?.('stopped') && Boolean(account);
      return AUTODL_MODELS.map((model) => ({
        ...model,
        source: 'capability',
        offline: !running,
        ...(running && account ? { accountId: account.id, accountIds: [account.id] } : {}),
        quotaState: 'unknown',
        eligibleAccountCount: running ? 1 : 0,
        totalAccountCount: readAccountsRaw(ctx, ctx?.manifest?.id || 'autodl').length,
        unavailableReason: running ? null : 'offline',
      }));
    },
    async execute(ctx, req = {}) {
      const body = req.body && typeof req.body === 'object' ? req.body : req;
      const modelId = String(req.model || body.model || '').trim();
      const model = AUTODL_MODELS.find((m) => m.id === modelId);
      if (!model) {
        return {
          status: 400,
          body: {
            code: 'AUTODL_UNKNOWN_MODEL',
            error: `未知的 AutoDL 模型：${modelId || '(空)'}。支持模型：${AUTODL_MODELS.map((m) => m.id).join('、')}`,
          },
        };
      }
      const account = pickEnabledAccount(ctx, req.accountId);
      if (!account) {
        return {
          status: 401,
          body: {
            code: 'AUTODL_ACCOUNT_REQUIRED',
            error: '尚未配置并启用 AutoDL 实例账号，请先在「登录账号 → 配置 API Key 账号」中填写实例服务地址与 API Key。',
          },
        };
      }
      const apiBase = apiBaseFromAccountUrl(account.baseUrl);
      if (!apiBase) {
        return {
          status: 400,
          body: {
            code: 'AUTODL_INVALID_BASE_URL',
            error: 'AutoDL 账号中的服务地址无效，请编辑账号并填写完整的 HTTPS（或本机 HTTP）实例地址。',
          },
        };
      }
      const isVideo = model.category === 'video';
      const endpointUrl = apiBase + (isVideo ? '/videos/generations' : '/images/generations');
      const prompt = extractPrompt(body);
      if (!prompt) {
        return {
          status: 400,
          body: {
            code: 'AUTODL_EMPTY_PROMPT',
            error: '缺少提示词（prompt），请输入描述后重试。',
          },
        };
      }

      const payload = isVideo
        ? {
            model: model.id,
            prompt,
            ...(body.duration !== undefined ? { duration: body.duration } : {}),
            ...(body.aspect_ratio ? { aspect_ratio: body.aspect_ratio } : {}),
            ...(body.size ? { size: body.size } : {}),
            ...(body.image || body.image_url ? { image: body.image || body.image_url } : {}),
          }
        : {
            model: model.id,
            prompt,
            ...(body.size ? { size: body.size } : { size: '1024x1024' }),
            ...(body.n !== undefined ? { n: body.n } : { n: 1 }),
            ...(body.response_format ? { response_format: body.response_format } : {}),
          };

      const headers = {
        'Content-Type': 'application/json',
        ...(account.apiKey ? { Authorization: `Bearer ${account.apiKey}` } : {}),
      };

      let res;
      try {
        res = await fetch(endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          redirect: 'error',
          signal: AbortSignal.timeout(model.timeoutSeconds * 1000),
        });
      } catch (err) {
        const mapped = formatNetworkError(err, endpointUrl, model.timeoutSeconds);
        return {
          status: mapped.status,
          body: { code: mapped.code, error: mapped.error },
        };
      }

      const rawText = await res.text();
      let data = null;
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        data = null;
      }

      if (!res.ok) {
        return {
          status: res.status,
          body: {
            code: 'AUTODL_HTTP_ERROR',
            error: formatHttpError(res.status, extractErrorDetail(data, rawText), endpointUrl),
          },
        };
      }

      if (!data || typeof data !== 'object') {
        return {
          status: 502,
          body: {
            code: 'AUTODL_INVALID_RESPONSE',
            error: `AutoDL 实例返回了非 JSON 响应（HTTP ${res.status}），请检查端点是否正确返回 OpenAI 兼容 JSON。`,
          },
        };
      }

      if (isVideo) {
        const videos = normalizeVideoOutputs(data);
        if (videos.length) {
          return {
            status: 200,
            state: 'succeeded',
            body: {
              ...data,
              status: 'succeeded',
              videos,
              data: videos.map((url) => ({ url })),
            },
          };
        }
        return {
          status: res.status,
          body: data,
        };
      }

      const images = normalizeImageOutputs(data);
      if (images.length) {
        return {
          status: 200,
          state: 'succeeded',
          body: {
            ...data,
            status: 'succeeded',
            images,
            data: images.map((url) => ({ url })),
          },
        };
      }
      return {
        status: res.status,
        body: data,
      };
    },
    async testModel(ctx, args = {}) {
      const t0 = Date.now();
      const res = await this.execute(ctx, {
        accountId: args.accountId,
        model: args.model,
        body: {
          model: args.model,
          prompt: String(args.prompt || 'a serene mountain lake at sunrise'),
        },
      });
      const ok = (res?.status || 500) < 400;
      const body = res?.body || {};
      const images = Array.isArray(body.images) ? body.images : [];
      const videos = Array.isArray(body.videos) ? body.videos : [];
      const text = ok
        ? images.length
          ? `[已生成 ${images.length} 张图片]`
          : videos.length
            ? `[已生成 ${videos.length} 段视频]`
            : JSON.stringify(body).slice(0, 300)
        : '';
      return {
        ok,
        text,
        images,
        videos,
        audios: [],
        error: ok ? '' : body.error || `HTTP ${res?.status || 500}`,
        elapsed_ms: Date.now() - t0,
      };
    },
  };
};
