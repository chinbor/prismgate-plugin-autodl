import { readFileSync } from 'node:fs';
import { API, AutoDLError, getWalletBalance, allProInstances } from './autodl-api.mjs';
import { normalizeUrl } from './inference.mjs';
import { run, shutdown, inspectAccountBinding, configFor, bindKey, discoveryKey } from './runner.mjs';
import { requireTemplate, templateForAccount, defaultTemplate } from './templates.mjs';
import { checkLocalEnvironment, formatEnvironmentNote } from './env-check.mjs';
export { checkLocalEnvironment };

const WEB = 'https://www.autodl.com/';
const recipes = JSON.parse(readFileSync(new URL('./recipes.json', import.meta.url), 'utf8'));
const recipeMap = new Map(recipes.map(item => [item.id, item]));

function listAccounts(ctx) {
  const rows = ctx.accounts?.list?.() ?? ctx.store?.read?.('ext-accounts/autodl') ?? [];
  return rows.filter(a => a?.apiKey?.trim() && a.mode !== 'web');
}

const enabled = (ctx, id) => listAccounts(ctx).filter(a => a.enabled !== false && (!id || a.id === id));

function modelsForAccount(ctx, account) {
  const template = templateForAccount(account);
  const discovery = ctx?.store?.read?.(discoveryKey(account.id));
  const useVerified = discovery &&
    discovery.templateId === template.id &&
    Array.isArray(discovery.verifiedModels);
  const allowedIds = useVerified ? discovery.verifiedModels : template.models;
  return {
    template,
    verified: Boolean(useVerified),
    recipes: allowedIds.map(id => recipeMap.get(id)).filter(Boolean),
  };
}

export const guides = () => [{
  id: 'autodl-token', title: '打开 AutoDL 控制台获取开发者 Token',
  description: '进入账号 → 设置 → 开发者 Token，添加账号时填昵称、Token 并选择运行模板（登录本身 0 费用，不自动建机）。',
  url: WEB, urlLabel: '打开 AutoDL 控制台获取开发者 Token ↗',
}];

export async function readAccountInfo(ctx, { accountId, profileId, account } = {}) {
  const row = account || (!profileId && enabled(ctx, accountId)[0]);
  const info = {
    source: 'AutoDL', checkedAt: Date.now(), quotaState: 'unknown',
    creditsLabel: '余额', creditsCurrency: '¥', identityMissingHint: '未识别当前 AutoDL 账号',
  };
  if (!row || !row.apiKey?.trim()) return { ...info, note: '请配置 AutoDL 开发者 Token。' };
  const template = templateForAccount(row);
  const [wallet, rows, env] = await Promise.all([
    getWalletBalance(row.apiKey),
    allProInstances(row.apiKey),
    checkLocalEnvironment().catch(() => null),
  ]);
  const instances = rows.filter(r => ['running', 'shutdown'].includes(r.status))
    .map(({ uuid, status, gpuName, gpuNum, pricePerHour }) => ({
      uuid, status, gpuName, gpuNum, pricePerHour: Number.isFinite(pricePerHour) ? pricePerHour : null,
    }));
  const online = instances.filter(r => r.status === 'running');
  const offline = instances.filter(r => r.status === 'shutdown');
  const gpuNames = [...new Set(instances.filter(r => r.gpuNum > 0).map(r => r.gpuName).filter(Boolean))];
  const summary = (label, list) => {
    const items = list.map(r => [
      r.gpuName || 'GPU 未知', String(r.uuid).slice(0, 8),
      r.pricePerHour === null ? '时价未知' : '¥' + r.pricePerHour + '/小时',
    ].join(' · '));
    return label + ' ' + list.length + ' 台' + (items.length ? ' (' + items.join('、') + ')' : '');
  };
  const binding = ctx?.store?.read?.(bindKey(row.id));
  const discovery = ctx?.store?.read?.(discoveryKey(row.id));
  const bindNote = binding?.uuid
    ? '实例 ' + String(binding.uuid).slice(0, 8) + '（' + binding.mode + '）'
    : '待首次调用按模板自动建机（当前 0 盘费）';
  const discoverNote = discovery && discovery.templateId === template.id && Array.isArray(discovery.verifiedModels)
    ? '已探测可用模型 ' + discovery.verifiedModels.length + '/' + template.models.length
    : '待首次开机探测模型（模板预声明 ' + template.models.length + ' 个）';
  const envNote = formatEnvironmentNote(env);
  const minimum = configFor(ctx).minBalance ?? 1;
  return {
    ...info, credits: wallet.assets, instances,
    metrics: [
      { key: 'online', label: '在线实例', value: online.length, unit: '台' },
      { key: 'shutdown', label: '已关机实例', value: offline.length, unit: '台' },
    ],
    quotaState: wallet.assets < minimum ? 'low' : 'ok',
    note: '模板：' + template.label + '；' + bindNote + '；' + discoverNote +
      (envNote ? '；' + envNote : '') +
      (gpuNames.length ? '；显卡型号：' + gpuNames.join('、') : '') +
      '；余额 ¥' + wallet.assets + '，代金券 ¥' + wallet.voucherBalance + '，累计消费 ¥' + wallet.accumulate +
      '，' + summary('在线', online) + '，' + summary('已关机', offline),
  };
}

const FAILOVER = {
  AUTODL_LOW_BALANCE: { retryAfterMs: 300000, status: 429 },
  AUTODL_RATE_LIMITED: { retryAfterMs: 60000, status: 429 },
  AUTODL_NO_STOCK: { retryAfterMs: 120000, status: 429 },
  AUTODL_FORBIDDEN: { retryAfterMs: 300000, status: 403 },
  AUTODL_CREATE_FORBIDDEN: { retryAfterMs: 300000, status: 403 },
};

function localFailover(err) {
  return {
    status: err.status === 403 ? 403 : 429,
    retryable: true,
    cooldownScope: 'account',
    retryAfterMs: err.retryAfterMs,
    body: { code: err.code, error: err.message, retryable: true, cooldownScope: 'account', retryAfterMs: err.retryAfterMs },
  };
}

export default ({ provider, failoverError }) => {
  const base = provider({ id: 'autodl', defaultUrl: API, guides });
  const failOver = typeof failoverError === 'function' ? failoverError : options => localFailover({
    ...options, code: options.code, message: options.error, status: options.status, retryAfterMs: options.retryAfterMs,
  });

  function failure(err, task = false) {
    if (task || err.retryable === false) {
      const known = err instanceof AutoDLError;
      return { status: known ? err.status : 502, retryable: false, state: err.state || 'failed', body: {
        code: known ? err.code : 'AUTODL_FAILURE',
        error: known ? err.message : '请求中断或响应无效，请检查服务和 AutoDL 控制台。',
        retryable: false,
      } };
    }
    if (err instanceof AutoDLError) {
      const plan = FAILOVER[err.code];
      if (plan) {
        return failOver({
          status: plan.status, cooldownScope: 'account', retryAfterMs: plan.retryAfterMs,
          code: err.code, error: err.message,
        });
      }
      return { status: err.status, retryable: false, body: { code: err.code, error: err.message, retryable: false } };
    }
    return { status: 502, retryable: false, body: { code: 'AUTODL_FAILURE', error: '请求中断或响应无效，请检查服务和 AutoDL 控制台。', retryable: false } };
  }

  function buildCatalog(ctx, activeAccounts, liveAccountIds) {
    const liveSet = new Set(liveAccountIds);
    if (!activeAccounts.length) {
      const fallbackModels = defaultTemplate().models.map(id => recipeMap.get(id)).filter(Boolean);
      return fallbackModels.map(recipe => ({
        ...recipe, source: 'capability', offline: true,
        accountId: undefined, accountIds: [], quotaState: 'unknown',
        eligibleAccountCount: 0, totalAccountCount: 0, unavailableReason: 'offline',
      }));
    }
    const perModel = new Map();
    for (const account of activeAccounts) {
      const { recipes: accRecipes, verified } = modelsForAccount(ctx, account);
      const isLive = liveSet.has(account.id);
      for (const recipe of accRecipes) {
        let entry = perModel.get(recipe.id);
        if (!entry) {
          entry = { recipe, accountIds: [], live: false, verified: false };
          perModel.set(recipe.id, entry);
        }
        entry.accountIds.push(account.id);
        if (isLive) entry.live = true;
        if (verified) entry.verified = true;
      }
    }
    return [...perModel.values()].map(({ recipe, accountIds, live, verified }) => ({
      ...recipe,
      source: live || verified ? 'live' : 'capability',
      offline: !accountIds.length,
      accountId: accountIds[0],
      accountIds,
      quotaState: 'unknown',
      eligibleAccountCount: accountIds.length,
      totalAccountCount: accountIds.length,
      unavailableReason: accountIds.length ? null : 'offline',
    }));
  }

  return {
    id: base.id, guides, readAccountInfo,
    async isRunning(ctx) {
      return !ctx.store.read('stopped') && enabled(ctx).length > 0;
    },
    async status(ctx) {
      const environment = await checkLocalEnvironment().catch(() => null);
      return {
        ...await base.status(ctx), running: await this.isRunning(ctx),
        accountDriver: 'api-key', supportsWebAuth: false,
        ...(environment ? { environment } : {}),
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
          !listAccounts(ctx).some(a => a.id === args.id) && op !== 'login') throw Error('找不到该 API 账号');
      const beforeIds = new Set(listAccounts(ctx).map(a => a.id));
      if (op === 'login') {
        const template = requireTemplate(args.meta?.templateId);
        const nextMeta = { ...(args.meta || {}), templateId: template.id };
        args = { ...args, label: args.label || 'AutoDL', baseUrl: normalizeUrl(args.baseUrl), meta: nextMeta };
      }
      if (args.id && (op === 'login' || op === 'removeAccount' || (op === 'toggleAccount' && !args.enabled))) {
        const old = enabled(ctx, args.id)[0];
        if (old) await shutdown(old);
      }
      const result = await base.accounts(ctx, op, args);
      if (op === 'removeAccount' && args.id) {
        ctx.store?.save?.(bindKey(args.id), null);
        ctx.store?.save?.(discoveryKey(args.id), null);
      }
      if (op === 'login') {
        const rows = listAccounts(ctx);
        const account = (args.id && rows.find(a => a.id === args.id)) ||
          rows.find(a => a.apiKey?.trim() === String(args.apiKey || '').trim()) || rows.at(-1);
        if (!account) throw new AutoDLError('ACCOUNT_REQUIRED', '登录后未找到 AutoDL 账号。', 401);
        try {
          await inspectAccountBinding(account, ctx, ctx.signal);
        } catch (err) {
          if (!beforeIds.has(account.id)) {
            await base.accounts(ctx, 'removeAccount', { id: account.id }).catch(() => {});
          }
          throw err;
        }
      }
      if (op !== 'accounts') return result;
      for (const row of result) row.mode = 'api-key';
      if (args.includeBenefits) {
        await Promise.all(result.map(async row => {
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
      return result;
    },
    endpoint(ctx, { accountId } = {}) {
      const account = enabled(ctx, accountId)[0];
      if (!account || ctx.store.read('stopped')) throw Error('请启用插件并配置 AutoDL 账号。');
      return { execution: 'plugin', mode: 'web', accountId: account.id, baseUrl: API, revision: account.revision };
    },
    discoverModels(ctx, account) {
      if (!account?.apiKey?.trim() || account.enabled === false) return [];
      const { recipes: accRecipes, verified } = modelsForAccount(ctx, account);
      return accRecipes.map(recipe => ({
        ...recipe,
        source: verified ? 'live' : 'capability',
        accountId: account.id,
      }));
    },
    async models(ctx, args = {}) {
      const active = enabled(ctx, args.accountId);
      const candidates = ctx.store.read('stopped') ? [] : active.filter(a => !args.pausedAccountIds?.includes(a.id));
      const checks = await Promise.allSettled(candidates.map(async account => {
        await getWalletBalance(account.apiKey, ctx.signal);
        return account.id;
      }));
      const live = checks.flatMap(check => check.status === 'fulfilled' && check.value ? [check.value] : []);
      return buildCatalog(ctx, candidates, live);
    },
    async execute(ctx, req = {}) {
      const body = req.body || req;
      const recipe = recipeMap.get(req.model || body.model);
      if (!recipe) return failure(new AutoDLError('UNKNOWN_MODEL', '未知的 AutoDL 模型。', 400), req.task);
      const account = enabled(ctx, req.accountId)[0];
      if (!account || ctx.store.read('stopped'))
        return failure(new AutoDLError('ACCOUNT_REQUIRED', '请启用插件并配置 AutoDL 开发者 Token。', 401), req.task);
      try { return await run(account, recipe, body, configFor(ctx), ctx, req); }
      catch (err) { return failure(err, req.task); }
    },
    async testModel(ctx, args = {}) {
      const start = Date.now();
      const recipe = recipeMap.get(args.model);
      const response = await this.execute(ctx, { ...args, prompt: args.prompt || recipe?.samplePrompt });
      if (response.status === 202) {
        return {
          ok: true,
          state: response.state,
          remote: response.remote,
          ...(response.keepAliveMs ? { keepAliveMs: response.keepAliveMs } : {}),
          text: '已提交，等待生成。',
          elapsed_ms: Date.now() - start,
        };
      }
      const { images = [], videos = [], error } = response.body;
      return {
        ok: response.status === 200, text: error ? '' : '已生成 ' + (images.length + videos.length) + ' 个媒体文件',
        images, videos, audios: [], error: error || '', elapsed_ms: Date.now() - start,
      };
    },
  };
};

export { configFor };
