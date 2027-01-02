import { readFileSync } from 'node:fs';
import { API, AutoDLError, getWalletBalance, allProInstances } from './autodl-api.mjs';
import { normalizeUrl } from './inference.mjs';
import { run, shutdown } from './runner.mjs';

const WEB = 'https://www.autodl.com/';
const recipes = JSON.parse(readFileSync(new URL('./recipes.json', import.meta.url), 'utf8'));
const storeKey = 'ext-accounts/autodl';
const isApiAccount = a => a.mode !== 'web' && !!a.apiKey?.trim();
const accounts = ctx => (ctx.store.read(storeKey) || []).filter(isApiAccount);
const enabled = (ctx, id) => accounts(ctx).filter(a => a.enabled !== false && (!id || a.id === id));
const cloneMeta = meta => (meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta } : undefined);

function extraMeta(args = {}) {
  const prev = cloneMeta(args.meta) || {};
  const raw = prev.instanceUuid ?? args.instanceUuid ?? args.extraFields?.instanceUuid;
  if (typeof raw === 'string') {
    const instanceUuid = raw.trim();
    if (instanceUuid) prev.instanceUuid = instanceUuid;
    else delete prev.instanceUuid;
  }
  return Object.keys(prev).length ? prev : undefined;
}

function persistAccountMeta(ctx, args = {}) {
  if (typeof ctx.store?.save !== 'function') return;
  const list = ctx.store.read(storeKey) || [];
  const apiKey = String(args.apiKey || '').trim();
  const target = args.id
    ? list.find(item => item.id === args.id)
    : [...list].reverse().find(item => item.mode !== 'web' && item.apiKey === apiKey);
  if (!target) return;
  const meta = extraMeta({ ...args, meta: { ...cloneMeta(target.meta), ...cloneMeta(args.meta) } });
  if (meta) target.meta = meta;
  else delete target.meta;
  ctx.store.save(storeKey, list);
}

// 只过滤 SDK 的只读视图，增删改仍使用完整列表，保留历史网页记录。
function apiView(ctx) {
  return { ...ctx, store: { read: key => key === storeKey ? accounts(ctx) : ctx.store.read(key) } };
}

export const guides = () => [{
  id: 'autodl-token', title: '打开 AutoDL 控制台获取开发者 Token',
  description: '进入账号 → 设置 → 开发者 Token，添加 API 账号时保留默认地址。自定义推理地址仅填写对应服务的密钥。',
  url: WEB, urlLabel: '打开 AutoDL 控制台获取开发者 Token ↗',
}];

export async function readAccountInfo(ctx, { accountId, profileId, account } = {}) {
  const row = account || (!profileId && enabled(ctx, accountId)[0]);
  const info = {
    source: 'AutoDL', checkedAt: Date.now(), quotaState: 'unknown',
    creditsLabel: '余额', creditsCurrency: '¥', identityMissingHint: '未识别当前 AutoDL 账号',
  };
  if (!row || !isApiAccount(row)) return { ...info, note: '请配置 AutoDL 开发者 Token。' };
  if (normalizeUrl(row.baseUrl) !== API) return { ...info, note: '直连推理服务，未查询 AutoDL 钱包。' };
  const [wallet, rows] = await Promise.all([getWalletBalance(row.apiKey), allProInstances(row.apiKey)]);
  const instances = rows.filter(r => ['running', 'shutdown'].includes(r.status))
    .map(({ uuid, status, gpuName, gpuNum, pricePerHour }) => ({
      uuid, status, gpuName, gpuNum, pricePerHour: Number.isFinite(pricePerHour) ? pricePerHour : null,
    }));
  const online = instances.filter(r => r.status === 'running');
  const offline = instances.filter(r => r.status === 'shutdown');
  const eligibleGpus = [...new Set(instances.filter(r => r.gpuNum > 0).map(r => r.gpuName).filter(Boolean))];
  const summary = (label, list) => {
    const items = list.map(r => [
      r.gpuName || 'GPU 未知', r.uuid.slice(0, 8),
      r.pricePerHour === null ? '时价未知' : '¥' + r.pricePerHour + '/小时',
    ].join(' · '));
    return label + ' ' + list.length + ' 台' + (items.length ? ' (' + items.join('、') + ')' : '');
  };
  const minimum = configFor(ctx, row).minBalance ?? 1;
  return {
    ...info, credits: wallet.assets, runtimeCount: online.length, eligibleGpus, instances,
    quotaState: wallet.assets < minimum ? 'low' : 'ok',
    note: '余额 ¥' + wallet.assets + '，代金券 ¥' + wallet.voucherBalance + '，累计消费 ¥' + wallet.accumulate +
      '，' + summary('在线', online) + '，' + summary('已关机', offline),
  };
}

export function configFor(ctx, account, recipe) {
  const legacy = ctx.store.read('autodl-config');
  const local = legacy?.accounts?.[account.id];
  const standard = ctx.config?.get?.() ?? ctx.getConfig?.() ?? ctx.store?.read?.('plugin-config/autodl');
  // 界面设置优先。旧配置保留按模型、账号和账号下模型覆盖的顺序。
  const merged = {
    ...(legacy ? {} : { autoCreate: true, transport: 'ssh', gpuSpecUuid: '5090-p' }),
    ...legacy, ...legacy?.recipes?.[recipe?.id], ...local, ...local?.recipes?.[recipe?.id],
    ...standard,
  };
  const accountBound = typeof account?.meta?.instanceUuid === 'string' ? account.meta.instanceUuid.trim() : '';
  const globalBound = typeof merged.instanceUuid === 'string' ? merged.instanceUuid.trim() : '';
  return { ...merged, instanceUuid: accountBound || globalBound };
}

const FAILOVER_COOLDOWN_MS = {
  AUTODL_LOW_BALANCE: 300000,
  AUTODL_RATE_LIMITED: 60000,
  AUTODL_NO_STOCK: 120000,
};

function failure(err, task = false) {
  if (task || err.retryable === false) {
    const known = err instanceof AutoDLError;
    return { status: known ? err.status : 502, retryable: false, state: 'failed', body: {
      code: known ? err.code : 'AUTODL_FAILURE',
      error: known ? err.message : '请求中断或响应无效，请检查服务和 AutoDL 控制台。',
      retryable: false,
    } };
  }
  if (err instanceof AutoDLError) {
    const retryAfterMs = FAILOVER_COOLDOWN_MS[err.code];
    if (retryAfterMs) {
      return {
        status: 429,
        retryable: true,
        cooldownScope: 'account',
        retryAfterMs,
        body: {
          code: err.code,
          error: err.message,
          retryable: true,
          cooldownScope: 'account',
          retryAfterMs,
        },
      };
    }
    return { status: err.status, body: { code: err.code, error: err.message } };
  }
  return { status: 502, body: { code: 'AUTODL_FAILURE', error: '请求中断或响应无效，请检查服务和 AutoDL 控制台。' } };
}

export default ({ provider }) => {
  const base = provider({ id: 'autodl', defaultUrl: API, guides });
  return {
    id: base.id, guides, readAccountInfo,
    async isRunning(ctx) {
      return !ctx.store.read('stopped') && enabled(ctx).length > 0;
    },
    async status(ctx) {
      return {
        ...await base.status(apiView(ctx)), running: await this.isRunning(ctx),
        accountDriver: 'api-key', supportsWebAuth: false,
      };
    },
    async power(ctx, op) {
      const result = await base.power(ctx, op);
      if (op === 'stop') await shutdown();
      return result;
    },
    async accounts(ctx, op, args = {}) {
      if (op === 'addAccount') op = 'login';
      if (args.id && ['login', 'toggleAccount', 'removeAccount'].includes(op) &&
          !accounts(ctx).some(a => a.id === args.id)) throw Error('找不到该 API 账号');
      if (op === 'login') args = { ...args, label: args.label || 'AutoDL', baseUrl: normalizeUrl(args.baseUrl) };
      if (args.id && (op === 'login' || op === 'removeAccount' || (op === 'toggleAccount' && !args.enabled))) {
        const old = enabled(ctx, args.id)[0];
        if (old) await shutdown(old);
      }
      if (op !== 'accounts') {
        const previous = args.id ? cloneMeta(accounts(ctx).find(item => item.id === args.id)?.meta) : undefined;
        const result = await base.accounts(ctx, op, args);
        if (op === 'login') persistAccountMeta(ctx, { ...args, meta: { ...previous, ...cloneMeta(args.meta) } });
        return result;
      }
      const stored = accounts(ctx);
      const rows = await base.accounts(apiView(ctx), op, args);
      for (const row of rows) {
        row.mode = 'api-key';
        const meta = cloneMeta(stored.find(item => item.id === row.id)?.meta);
        if (meta) row.meta = meta;
      }
      if (args.includeBenefits) {
        await Promise.all(rows.map(async row => {
          if (!row.enabled || args.pausedAccountIds?.includes(row.id)) return;
          try { row.accountInfo = await readAccountInfo(ctx, { accountId: row.id }); }
          catch (err) {
            row.accountInfo = {
              checkedAt: Date.now(), quotaState: 'unknown', note: failure(err).body.error,
              creditsLabel: '余额', creditsCurrency: '¥', identityMissingHint: '未识别当前 AutoDL 账号',
            };
          }
        }));
      }
      return rows;
    },
    endpoint(ctx, { accountId } = {}) {
      const account = enabled(ctx, accountId)[0];
      if (!account || ctx.store.read('stopped')) throw Error('请启用插件并配置 AutoDL 账号。');
      // 新宿主按 execution: 'plugin' 回调 execute；保留 mode: 'web' 供旧宿主平滑过渡。
      return { execution: 'plugin', mode: 'web', accountId: account.id, baseUrl: normalizeUrl(account.baseUrl),
        revision: account.revision };
    },
    async models(ctx, args = {}) {
      const active = enabled(ctx, args.accountId);
      const candidates = ctx.store.read('stopped') ? [] : active.filter(a => !args.pausedAccountIds?.includes(a.id));
      const checks = await Promise.allSettled(candidates.map(async account => {
        if (normalizeUrl(account.baseUrl) !== API) return;
        await getWalletBalance(account.apiKey, ctx.signal);
        return account.id;
      }));
      const live = checks.flatMap(check => check.status === 'fulfilled' && check.value ? [check.value] : []);
      const ids = live.length ? live : candidates.map(a => a.id);
      return recipes.map(recipe => ({
        ...recipe, source: live.length ? 'live' : 'capability', offline: !ids.length, accountId: ids[0], accountIds: ids,
        quotaState: 'unknown', eligibleAccountCount: ids.length, totalAccountCount: active.length,
        unavailableReason: ids.length ? null : 'offline',
      }));
    },
    async execute(ctx, req = {}) {
      const body = req.body || req;
      const recipe = recipes.find(r => r.id === (req.model || body.model));
      if (!recipe) return failure(new AutoDLError('UNKNOWN_MODEL', '未知的 AutoDL 模型。', 400), req.task);
      const account = enabled(ctx, req.accountId)[0];
      if (!account || ctx.store.read('stopped'))
        return failure(new AutoDLError('ACCOUNT_REQUIRED', '请启用插件并配置 AutoDL 开发者 Token 或推理服务账号。', 401), req.task);
      try { return await run(account, recipe, body, configFor(ctx, account, recipe), ctx, req); }
      catch (err) { return failure(err, req.task); }
    },
    async testModel(ctx, args = {}) {
      const start = Date.now();
      const recipe = recipes.find(r => r.id === args.model);
      const response = await this.execute(ctx, { ...args, prompt: args.prompt || recipe?.samplePrompt });
      if (response.status === 202) return { ok: true, state: response.state, remote: response.remote, text: '已提交，等待生成。', elapsed_ms: Date.now() - start };
      const { images = [], videos = [], error } = response.body;
      return {
        ok: response.status === 200, text: error ? '' : '已生成 ' + (images.length + videos.length) + ' 个媒体文件',
        images, videos, audios: [], error: error || '', elapsed_ms: Date.now() - start,
      };
    },
  };
};
