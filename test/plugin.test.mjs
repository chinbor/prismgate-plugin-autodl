import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { API } from '../autodl-api.mjs';
import pluginFactory, { configFor } from '../index.mjs';
import { runtime, shutdown, keepAliveMsFor, bindKey, discoveryKey } from '../runner.mjs';
import { prepareInputs, workflow, referenceNode } from '../comfy-workflows.mjs';
import { TEMPLATES, resolveImagePlan, evaluateObjectInfo } from '../templates.mjs';
import { bootstrapScriptFor } from '../provision.mjs';
import { checkLocalEnvironment, setEnvProbe } from '../env-check.mjs';
import { inspect, evaluateCheckResult } from '../check.mjs';

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(new URL('../prism-plugin.json', import.meta.url), 'utf8'));
const recipes = JSON.parse(readFileSync(new URL('../recipes.json', import.meta.url), 'utf8'));

/** 自包含测试桩：不依赖相邻宿主仓库路径，保证单仓完全独立可测试。 */
function failoverError({ status = 429, scope, cooldownScope, retryAfterMs = 60000, code = 'RATE_LIMITED', error = '上游限流' } = {}) {
  const resolvedScope = cooldownScope || scope || 'account';
  return {
    status,
    retryable: true,
    cooldownScope: resolvedScope,
    retryAfterMs,
    body: { code, retryable: true, error },
  };
}

function assertFailoverContract(response, expected = {}) {
  assert.equal(response?.retryable, true);
  assert.ok([429, 403].includes(response?.status));
  if (expected.status !== undefined) assert.equal(response.status, expected.status);
  if (expected.cooldownScope !== undefined) assert.equal(response.cooldownScope, expected.cooldownScope);
  assert.equal(response?.body?.retryable, true);
  return response;
}

function mockProvider({ id, defaultUrl, guides }) {
  const key = 'ext-accounts/' + id;
  const read = ctx => (Array.isArray(ctx.store.read(key)) ? ctx.store.read(key) : []);
  const save = (ctx, rows) => ctx.store.save(key, rows);
  return {
    id,
    async status(ctx) {
      const rows = read(ctx);
      return {
        id,
        running: !ctx.store.read('stopped') && rows.some(a => a.enabled !== false),
        defaultUrl,
        guides: typeof guides === 'function' ? guides(ctx) : [],
        account: { total: rows.length, ready: rows.filter(a => a.enabled !== false).length },
      };
    },
    async power(ctx, op) {
      ctx.store.save('stopped', op === 'stop');
      return op !== 'stop';
    },
    async accounts(ctx, op, args = {}) {
      const rows = read(ctx);
      if (op === 'accounts') return rows.map(({ apiKey: _secret, ...pub }) => ({ ...pub }));
      if (op === 'login') {
        const idx = args.id ? rows.findIndex(r => r.id === args.id) : -1;
        const row = {
          id: idx >= 0 ? rows[idx].id : 'acc-' + (rows.length + 1),
          label: args.label || id,
          apiKey: args.apiKey,
          baseUrl: args.baseUrl || defaultUrl,
          enabled: true,
          status: 'ok',
          revision: 'rev-' + Date.now(),
          ...(args.meta ? { meta: args.meta } : {}),
        };
        if (idx >= 0) rows[idx] = row;
        else rows.push(row);
        save(ctx, rows);
        return { status: 'success', id: row.id };
      }
      if (op === 'removeAccount') {
        save(ctx, rows.filter(r => r.id !== args.id));
        return { ok: true };
      }
      if (op === 'toggleAccount') {
        save(ctx, rows.map(r => (r.id === args.id ? { ...r, enabled: Boolean(args.enabled) } : r)));
        return { ok: true };
      }
      throw Error('unsupported op ' + op);
    },
  };
}

function createMockPluginContext({ id, accounts = [], manifest: mf }) {
  const data = new Map();
  data.set('ext-accounts/' + id, accounts.map(a => ({ ...a })));
  const store = {
    read: k => data.get(k),
    save: (k, v) => {
      if (v === undefined) data.delete(k);
      else data.set(k, v);
    },
  };
  return {
    pluginDir,
    manifest: mf,
    store,
    accounts: {
      list: () => (Array.isArray(data.get('ext-accounts/' + id)) ? data.get('ext-accounts/' + id) : []),
    },
    config: { get: () => ({}) },
  };
}

const plugin = () => pluginFactory({ provider: mockProvider, failoverError });
const tokenA = 'token-account-a';
const tokenB = 'token-account-b';
const accountA = {
  id: 'acc-a', apiKey: tokenA, baseUrl: API, enabled: true, revision: 'r-a',
  meta: { templateId: 'short-drama-5090' },
};
const accountB = {
  id: 'acc-b', apiKey: tokenB, baseUrl: API, enabled: true, revision: 'r-b',
  meta: { templateId: 'short-drama-5090' },
};
const defaultTpl = TEMPLATES[0];
const instanceA = {
  uuid: 'pro-aaaa1111', status: 'shutdown', gpu_spec_uuid: '5090-p',
  cg_application_info: { application_uuid: 'spcwDDc6XW' }, started_at: { Time: '2027-01-02T00:00:00Z' },
  proxy_host: 'connect.westd.seetacloud.com', ssh_port: 12345, root_password: 'ssh-secret',
};

const FULL_OBJECT_INFO = {
  MiniMaxH3ImageToVideo: {},
  H3SigmaRefiner: {},
  SaveVideo: {},
  DenoMiniMaxH3ReferenceToVideo: { input: { optional: { 'ref_audios.ref_audio_0': ['AUDIO'] } } },
  ZealmanH3LoadImageToRefImages: {},
  VHS_LoadAudioUpload: {},
  VHS_VideoCombine: {},
  TextEncodeQwenImageEditPlus: {},
  'LayerUtility: ImageScaleByAspectRatio V2': {},
  SaveImage: {},
  WanVideoModelLoader: {},
  WanVideoSampler: {},
  WanVideoDecode: {},
};

const ok = data => Response.json({ code: 'Success', data });

function withTemplateImage(t, overrides = {}) {
  const prev = { ...defaultTpl.image };
  Object.assign(defaultTpl.image, overrides);
  runtime.probeDelayMs = 1;
  t.after(async () => {
    Object.assign(defaultTpl.image, prev);
    runtime.connect = null;
    runtime.provision = null;
    runtime.probeDelayMs = 2500;
    await shutdown().catch(() => {});
    runtime.reset();
  });
}

function ctxFor(accounts, config = { idleAutoStopSec: 0, minBalance: 1 }) {
  const ctx = createMockPluginContext({
    id: 'autodl',
    accounts,
    manifest,
  });
  ctx.config = { get: () => config };
  ctx.manifest = manifest;
  return ctx;
}

function parseUrl(url) {
  return new URL(url, API);
}

test('清单权限、accountPrompt 模板下拉、minHostVersion 与精简配置项符合规范', () => {
  assert.deepEqual(manifest.configSchema.map(field => field.key), ['idleAutoStopSec', 'minBalance']);
  assert.deepEqual(Object.fromEntries(manifest.configSchema.map(field => [field.key, field.default])), {
    idleAutoStopSec: 300, minBalance: 1,
  });
  assert.equal(manifest.protocolVersion, 1);
  assert.equal(manifest.accountDriver, 'api-key');
  assert.equal(manifest.minHostVersion, '3.0.0-beta.2');
  assert.equal(manifest.accountPrompt.hideBaseUrl, true);
  assert.deepEqual(manifest.accountPrompt.extraFields.map(f => f.key), ['templateId', 'instanceUuid']);
  assert.equal(manifest.accountPrompt.extraFields[0].type, 'select');
  assert.equal(manifest.accountPrompt.extraFields[0].default, 'short-drama-5090');
  assert.equal(manifest.accountPrompt.extraFields[1].optional, true);
  assert.ok(Array.isArray(manifest.permissions.network) && manifest.permissions.network.includes('www.autodl.art'));
  assert.ok(Array.isArray(manifest.permissions.cli) && manifest.permissions.cli.includes('ssh'));
  assert.equal(manifest.permissions.filesystem, 'plugin-data');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, manifest.version);
  assert.ok(pkg.files.includes('templates.json'));
  assert.ok(pkg.files.includes('templates.mjs'));
  assert.ok(pkg.files.includes('provision.mjs'));
  assert.ok(pkg.files.includes('env-check.mjs'));
  assert.equal(pkg.version, manifest.version);
  for (const file of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) assert.ok(!pkg.files.includes(file));
  assert.deepEqual(manifest.prerequisites.map(p => [p.name, p.optional]), [['ssh', false], ['node', true]]);
  assert.equal(manifest.prerequisites[0].label, 'OpenSSH 客户端');
  const checked = inspect(pluginDir, { marketStrict: true });
  evaluateCheckResult(checked, { strict: true, security: true });
  assert.equal(checked.security.level, 'pass');
});

test('四模型显式声明 category，默认参数与 5090 定稿工作流完全对齐', () => {
  const models = plugin().discoverModels({ store: { read: () => null } }, accountA);
  assert.deepEqual(models.map(row => row.id), ['minimax-h3', 'minimax-h3-ref2va', 'qwen-image-edit', 'wan2.2-i2v']);
  assert.deepEqual(models.map(row => row.category), ['video', 'video', 'image', 'video']);

  const h3 = recipes.find(row => row.id === 'minimax-h3');
  const h3Graph = workflow(h3, prepareInputs(h3, { prompt: '镜头推进', image: 'a.png' }), 'INT8', null, 1);
  const h3Nodes = Object.values(h3Graph);
  assert.ok(h3Nodes.some(n => n.class_type === 'MiniMaxH3ImageToVideo' && n.inputs.length === 124));
  assert.ok(h3Nodes.some(n => n.class_type === 'H3SigmaRefiner' && n.inputs.extra_steps === 2 && n.inputs.start_at_sigma === 0.65));
  assert.equal(h3Nodes.some(n => n.class_type === 'LoraLoaderModelOnly'), false);

  const ref = recipes.find(row => row.id === 'minimax-h3-ref2va');
  const refGraph = workflow(ref, prepareInputs(ref, { prompt: '唱歌口播', image: 'face.png', audio: 'voice.mp3' }), 'INT8', FULL_OBJECT_INFO[referenceNode], 2);
  const refNodes = Object.values(refGraph);
  assert.ok(refNodes.some(n => n.class_type === 'DenoMiniMaxH3ReferenceToVideo' && n.inputs.width === 768 && n.inputs.height === 1344));
  assert.ok(refNodes.some(n => n.class_type === 'VHS_VideoCombine' && n.inputs.format === 'video/h264-mp4'));

  const qwen = recipes.find(row => row.id === 'qwen-image-edit');
  const qwenGraph = workflow(qwen, prepareInputs(qwen, { prompt: '换清晨背景', image: 'ref.png' }), 'INT8', null, 3);
  assert.ok(Object.values(qwenGraph).some(n => n.class_type === 'UNETLoader' && n.inputs.unet_name === 'qwen/qwen_image_edit_2511_fp8mixed.safetensors'));

  const wan = recipes.find(row => row.id === 'wan2.2-i2v');
  const wanGraph = workflow(wan, prepareInputs(wan, { prompt: '人物挥手微笑', image: 'first.png' }), 'INT8', null, 5);
  assert.equal(Object.values(wanGraph).filter(n => n.class_type === 'WanVideoSampler').length, 2);
});

test('登录严格 0 费用：无实例时仅校验 Token 并记为 pending-lazy，绝不建机不开机', async t => {
  withTemplateImage(t, { applicationUuid: '' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const parsed = parseUrl(url);
    calls.push([options.method || 'GET', parsed.pathname]);
    if (parsed.pathname.endsWith('/wallet/balance')) return ok({ assets: 62560, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list')) return ok({ list: [], max_page: 1 });
    throw new Error('unexpected ' + parsed.pathname);
  });
  const ctx = ctxFor([]);
  const res = await plugin().accounts(ctx, 'login', {
    label: 'new-user',
    apiKey: tokenA,
    baseUrl: API,
    meta: { templateId: 'short-drama-5090' },
  });
  assert.equal(res.status, 'success');
  const [saved] = ctx.accounts.list();
  assert.equal(saved.meta.templateId, 'short-drama-5090');
  const binding = ctx.store.read(bindKey(saved.id));
  assert.equal(binding.mode, 'pending-lazy');
  assert.equal(binding.uuid, '');
  assert.equal(calls.some(c => /\/(create|power_on|power_off)$/.test(c[1])), false);
});

test('登录复用已有 5090 或显式短 ID 绑定：不改原实例状态，不存在的绑定 ID 直接报错回滚', async t => {
  withTemplateImage(t, { applicationUuid: '' });
  const existing = { ...instanceA, uuid: 'pro-7922883b91cc', status: 'running' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = parseUrl(url);
    calls.push(parsed.pathname);
    if (parsed.pathname.endsWith('/wallet/balance')) return ok({ assets: 62560, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list')) return ok({ list: [existing], max_page: 1 });
    throw new Error('unexpected ' + parsed.pathname);
  });
  const ctx = ctxFor([]);
  // 显式绑定短 ID 成功，且不关停原本在线实例
  await plugin().accounts(ctx, 'login', {
    label: 'cathy',
    apiKey: tokenA,
    baseUrl: API,
    meta: { templateId: 'short-drama-5090', instanceUuid: '7922883b' },
  });
  const [saved] = ctx.accounts.list();
  assert.equal(ctx.store.read(bindKey(saved.id)).uuid, 'pro-7922883b91cc');
  assert.equal(ctx.store.read(bindKey(saved.id)).mode, 'explicit-bound');
  assert.equal(calls.some(p => p.endsWith('/power_off')), false);

  // 绑定不存在的实例 ID 直接报错并回滚账号
  await assert.rejects(
    plugin().accounts(ctx, 'login', {
      label: 'bad',
      apiKey: tokenB,
      baseUrl: API,
      meta: { templateId: 'short-drama-5090', instanceUuid: 'pro-missing' },
    }),
    { code: 'AUTODL_BOUND_INSTANCE_NOT_FOUND' },
  );
  assert.equal(ctx.accounts.list().length, 1);
});

test('无自有应用镜像时首次调用自动按公开底座建机、跑增量脚本、探测模型并出图后关机，第二次跳过初始化', async t => {
  withTemplateImage(t, { applicationUuid: '', privateImageUuid: '', fallbackApplicationUuid: 'spcwDDc6XW' });
  let created = false;
  let status = 'running';
  let createPayload = null;
  let powerOffCount = 0;
  let provisionCalls = 0;
  let objectInfoCalls = 0;

  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const parsed = parseUrl(url);
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname === '/system_stats') return new Response('{}', { status: 200 });
      if (parsed.pathname === '/object_info') {
        objectInfoCalls += 1;
        return Response.json(FULL_OBJECT_INFO);
      }
      if (parsed.pathname === '/upload/image') return Response.json({ name: 'ref.png' });
      if (parsed.pathname === '/free') return new Response(null, { status: 200 });
      if (parsed.pathname === '/prompt') return Response.json({ prompt_id: 'prompt-img-1' });
      if (parsed.pathname === '/history/prompt-img-1') {
        return Response.json({
          'prompt-img-1': {
            status: { completed: true, status_str: 'success' },
            outputs: { 9: { images: [{ filename: 'out.png', subfolder: 'prismgate', type: 'output' }] } },
          },
        });
      }
      if (parsed.pathname === '/view') return new Response(Buffer.from('png-bytes'), { status: 200 });
      throw new Error('unexpected comfy ' + parsed.pathname);
    }
    if (parsed.pathname.endsWith('/wallet/balance')) return ok({ assets: 60000, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list')) {
      return ok({
        list: created ? [{ ...instanceA, uuid: 'pro-fallback-1', status }] : [],
        max_page: 1,
      });
    }
    if (parsed.pathname.endsWith('/instance/pro/create')) {
      created = true;
      status = 'running';
      createPayload = JSON.parse(options.body);
      return ok('pro-fallback-1');
    }
    if (parsed.pathname.endsWith('/instance/pro/power_on')) {
      status = 'running';
      return ok(null);
    }
    if (parsed.pathname.endsWith('/instance/pro/power_off')) {
      status = 'shutdown';
      powerOffCount += 1;
      return ok(null);
    }
    throw new Error('unexpected ' + parsed.pathname);
  });
  runtime.provision = async (_row, tpl) => {
    provisionCalls += 1;
    assert.equal(tpl.id, 'short-drama-5090');
    return { skipped: false, scriptId: tpl.provision.scriptId };
  };
  runtime.connect = async (_row, _signal, action) => action({ url: 'http://127.0.0.1:6006' }, AbortSignal.timeout(5000));

  const ctx = ctxFor([accountA]);
  const first = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'qwen-image-edit', body: { prompt: '换清晨背景', image: 'ref.png' },
  });
  assert.equal(first.status, 200);
  assert.equal(createPayload.gpu_spec_uuid, '5090-p');
  assert.equal(createPayload.application_uuid, 'spcwDDc6XW');
  assert.equal(provisionCalls, 1);
  assert.equal(objectInfoCalls, 1);
  assert.equal(powerOffCount, 1);
  assert.deepEqual(ctx.store.read(discoveryKey('acc-a')).verifiedModels, [
    'minimax-h3', 'minimax-h3-ref2va', 'qwen-image-edit', 'wan2.2-i2v',
  ]);

  // 第二次调用：复用已初始化的实例，不再建机、不再跑增量脚本、命中模型发现缓存
  const second = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'qwen-image-edit', body: { prompt: '改夜景', image: 'ref.png' },
  });
  assert.equal(second.status, 200);
  assert.equal(provisionCalls, 1);
  assert.equal(objectInfoCalls, 1);
  assert.equal(powerOffCount, 2);
});

test('工作日填入自有应用镜像 UUID 后自动优先按自有应用建机并跳过增量脚本', async t => {
  withTemplateImage(t, {
    applicationUuid: 'owned-short-drama-uuid',
    privateImageUuid: 'image-a8830fafba',
    fallbackApplicationUuid: 'spcwDDc6XW',
  });
  let created = false;
  let createPayload = null;
  let provisionCalls = 0;

  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const parsed = parseUrl(url);
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname === '/system_stats') return new Response('{}', { status: 200 });
      if (parsed.pathname === '/object_info') return Response.json(FULL_OBJECT_INFO);
      if (parsed.pathname === '/upload/image') return Response.json({ name: 'ref.png' });
      if (parsed.pathname === '/free') return new Response(null, { status: 200 });
      if (parsed.pathname === '/prompt') return Response.json({ prompt_id: 'prompt-owned-1' });
      if (parsed.pathname === '/history/prompt-owned-1') {
        return Response.json({
          'prompt-owned-1': {
            status: { completed: true, status_str: 'success' },
            outputs: { 9: { images: [{ filename: 'owned.png', subfolder: '', type: 'output' }] } },
          },
        });
      }
      if (parsed.pathname === '/view') return new Response(Buffer.from('png'), { status: 200 });
    }
    if (parsed.pathname.endsWith('/wallet/balance')) return ok({ assets: 60000, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list')) {
      return ok({ list: created ? [{ ...instanceA, uuid: 'pro-owned-1', status: 'running' }] : [], max_page: 1 });
    }
    if (parsed.pathname.endsWith('/instance/pro/create')) {
      created = true;
      createPayload = JSON.parse(options.body);
      return ok('pro-owned-1');
    }
    if (parsed.pathname.endsWith('/instance/pro/power_off')) return ok(null);
    throw new Error('unexpected ' + parsed.pathname);
  });
  runtime.provision = async () => {
    provisionCalls += 1;
    return { skipped: false };
  };
  runtime.connect = async (_row, _signal, action) => action({ url: 'http://127.0.0.1:6006' }, AbortSignal.timeout(5000));

  const ctx = ctxFor([accountA]);
  const res = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'qwen-image-edit', body: { prompt: '改背景', image: 'ref.png' },
  });
  assert.equal(res.status, 200);
  assert.equal(createPayload.application_uuid, 'owned-short-drama-uuid');
  assert.equal(provisionCalls, 0);
  assert.equal(ctx.store.read(bindKey('acc-a')).mode, 'owned-app');
});

test('私有镜像建机接口报 API_ERROR 时自动平滑降级到公开底座与增量初始化', async t => {
  withTemplateImage(t, {
    applicationUuid: '',
    privateImageUuid: 'image-a8830fafba',
    fallbackApplicationUuid: 'spcwDDc6XW',
  });
  const createBodies = [];
  let created = false;
  let provisionCalls = 0;

  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const parsed = parseUrl(url);
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname === '/system_stats') return new Response('{}', { status: 200 });
      if (parsed.pathname === '/object_info') return Response.json(FULL_OBJECT_INFO);
      if (parsed.pathname === '/upload/image') return Response.json({ name: 'ref.png' });
      if (parsed.pathname === '/free') return new Response(null, { status: 200 });
      if (parsed.pathname === '/prompt') return Response.json({ prompt_id: 'p1' });
      if (parsed.pathname === '/history/p1') {
        return Response.json({
          p1: {
            status: { completed: true, status_str: 'success' },
            outputs: { 9: { images: [{ filename: 'ok.png', subfolder: '', type: 'output' }] } },
          },
        });
      }
      if (parsed.pathname === '/view') return new Response(Buffer.from('png'), { status: 200 });
    }
    if (parsed.pathname.endsWith('/wallet/balance')) return ok({ assets: 60000, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list')) {
      return ok({ list: created ? [{ ...instanceA, uuid: 'pro-fb-2', status: 'running' }] : [], max_page: 1 });
    }
    if (parsed.pathname.endsWith('/instance/pro/image/private/list')) {
      return ok({ list: [{ image_uuid: 'image-a8830fafba', name: 'short-drama-5090-v2', status: 'finished' }] });
    }
    if (parsed.pathname.endsWith('/instance/pro/create')) {
      const body = JSON.parse(options.body);
      createBodies.push(body);
      if (body.image_uuid) return Response.json({ code: 'InvalidParam', msg: 'unsupported image_uuid' }, { status: 400 });
      created = true;
      return ok('pro-fb-2');
    }
    if (parsed.pathname.endsWith('/instance/pro/power_off')) return ok(null);
    throw new Error('unexpected ' + parsed.pathname);
  });
  runtime.provision = async () => {
    provisionCalls += 1;
    return { skipped: false };
  };
  runtime.connect = async (_row, _signal, action) => action({ url: 'http://127.0.0.1:6006' }, AbortSignal.timeout(5000));

  const ctx = ctxFor([accountA]);
  const res = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'qwen-image-edit', body: { prompt: '改背景', image: 'ref.png' },
  });
  assert.equal(res.status, 200);
  assert.equal(createBodies.length, 2);
  assert.equal(createBodies[0].image_uuid, 'image-a8830fafba');
  assert.equal(createBodies[1].application_uuid, 'spcwDDc6XW');
  assert.equal(provisionCalls, 1);
  assert.equal(ctx.store.read(bindKey('acc-a')).mode, 'fallback-app');
});

test('ComfyUI /object_info 缺节点时拒绝提交并按真实探测结果收敛账号可见模型', async t => {
  withTemplateImage(t, { applicationUuid: '' });
  const partialNodes = { ...FULL_OBJECT_INFO };
  delete partialNodes.WanVideoSampler;

  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = parseUrl(url);
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname === '/system_stats') return new Response('{}', { status: 200 });
      if (parsed.pathname === '/object_info') return Response.json(partialNodes);
      throw new Error('should not submit when nodes missing: ' + parsed.pathname);
    }
    if (parsed.pathname.endsWith('/wallet/balance')) return ok({ assets: 60000, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list')) return ok({ list: [{ ...instanceA, status: 'running' }], max_page: 1 });
    throw new Error('unexpected ' + parsed.pathname);
  });
  runtime.connect = async (_row, _signal, action) => action({ url: 'http://127.0.0.1:6006' }, AbortSignal.timeout(5000));

  const ctx = ctxFor([accountA]);
  const res = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'wan2.2-i2v', body: { prompt: '推进', image: 'a.png' },
  });
  assert.equal(res.status, 502);
  assert.equal(res.body.code, 'AUTODL_MISSING_NODES');
  assert.match(res.body.error, /WanVideoSampler/);

  const discovered = plugin().discoverModels(ctx, accountA);
  assert.deepEqual(discovered.map(m => m.id), ['minimax-h3', 'minimax-h3-ref2va', 'qwen-image-edit']);
  assert.ok(discovered.every(m => m.source === 'live'));
});

test('显式绑定的实例若后来被释放，直接报 AUTODL_BOUND_INSTANCE_NOT_FOUND 且绝不偷偷建新机', async t => {
  withTemplateImage(t, { applicationUuid: 'owned-app' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = parseUrl(url);
    calls.push(parsed.pathname);
    if (parsed.pathname.endsWith('/instance/pro/list')) return ok({ list: [], max_page: 1 });
    throw new Error('unexpected ' + parsed.pathname);
  });
  const boundAccount = { ...accountA, meta: { templateId: 'short-drama-5090', instanceUuid: 'pro-deleted' } };
  const ctx = ctxFor([boundAccount]);
  const res = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'qwen-image-edit', body: { prompt: '改背景', image: 'a.png' },
  });
  assert.equal(res.status, 404);
  assert.equal(res.body.code, 'AUTODL_BOUND_INSTANCE_NOT_FOUND');
  assert.equal(calls.some(p => p.endsWith('/create')), false);
});

test('低余额、无库存、限流与权限拒绝返回宿主 failoverError 契约', async t => {
  withTemplateImage(t, { applicationUuid: 'owned-app' });
  let mode = 'balance';
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = parseUrl(url);
    if (parsed.pathname.endsWith('/wallet/balance'))
      return ok({ assets: mode === 'balance' ? 100 : 20000, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list'))
      return ok({ list: mode === 'balance' ? [{ ...instanceA, status: 'shutdown' }] : [], max_page: 1 });
    if (parsed.pathname.endsWith('/instance/pro/create')) {
      if (mode === 'stock') return Response.json({ code: 'OutOfStock', msg: '库存不足' }, { status: 409 });
      if (mode === 'rate') return Response.json({ code: 'TooManyRequests', msg: '请求频率过高' }, { status: 429 });
      if (mode === 'forbidden') return Response.json({ code: 'PermissionDenied', msg: '无创建权限' }, { status: 403 });
    }
    throw new Error('unexpected ' + parsed.pathname);
  });
  const ctx = ctxFor([accountA]);
  const low = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'qwen-image-edit', body: { prompt: '改背景', image: 'a.png' },
  });
  assertFailoverContract(low, { status: 429, cooldownScope: 'account' });
  assert.equal(low.body.code, 'AUTODL_LOW_BALANCE');

  for (const [nextMode, expectedStatus, expectedCode] of [
    ['stock', 429, 'AUTODL_NO_STOCK'],
    ['rate', 429, 'AUTODL_RATE_LIMITED'],
    ['forbidden', 403, 'AUTODL_CREATE_FORBIDDEN'],
  ]) {
    mode = nextMode;
    const res = await plugin().execute(ctx, {
      accountId: 'acc-a', model: 'qwen-image-edit', body: { prompt: '改背景', image: 'a.png' },
    });
    assertFailoverContract(res, { status: expectedStatus, cooldownScope: 'account' });
    assert.equal(res.body.code, expectedCode);
  }
});

test('异步任务返回 202 + keepAliveMs，进程重启后恢复轮询并下载 -audio.mp4，唤醒实例完成后自动关机', async t => {
  withTemplateImage(t, { applicationUuid: '' });
  const tokens = [];
  let status = 'shutdown';
  let completed = false;
  let powerOffCount = 0;
  let viewedFilename = '';
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const parsed = parseUrl(url);
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname === '/system_stats') return new Response('{}', { status: 200 });
      if (parsed.pathname === '/object_info') return Response.json(FULL_OBJECT_INFO);
      if (parsed.pathname === '/object_info/' + referenceNode) {
        return Response.json({ [referenceNode]: FULL_OBJECT_INFO[referenceNode] });
      }
      if (parsed.pathname === '/upload/image') return Response.json({ name: 'uploaded.bin' });
      if (parsed.pathname === '/free') return new Response(null, { status: 200 });
      if (parsed.pathname === '/prompt') return Response.json({ prompt_id: 'prompt-ref-1' });
      if (parsed.pathname === '/history/prompt-ref-1') {
        if (!completed) return Response.json({});
        return Response.json({
          'prompt-ref-1': {
            status: { completed: true, status_str: 'success' },
            outputs: {
              216: {
                gifs: [
                  { filename: 'h3-ref2va_00001.mp4', subfolder: 'prismgate', type: 'output' },
                  { filename: 'h3-ref2va_00001-audio.mp4', subfolder: 'prismgate', type: 'output' },
                ],
              },
            },
          },
        });
      }
      if (parsed.pathname === '/view') {
        viewedFilename = parsed.searchParams.get('filename') || '';
        return new Response(Buffer.from('fake-mp4-bytes'), { status: 200 });
      }
      throw new Error('unexpected comfy ' + parsed.pathname);
    }
    tokens.push(options.headers?.Authorization);
    if (parsed.pathname.endsWith('/wallet/balance')) return ok({ assets: 20000, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list')) return ok({ list: [{ ...instanceA, status }], max_page: 1 });
    if (parsed.pathname.endsWith('/instance/pro/snapshot')) return ok({ ...instanceA, status });
    if (parsed.pathname.endsWith('/instance/pro/power_on')) {
      status = 'running';
      return ok(null);
    }
    if (parsed.pathname.endsWith('/instance/pro/power_off')) {
      status = 'shutdown';
      powerOffCount += 1;
      return ok(null);
    }
    throw new Error('unexpected ' + parsed.pathname);
  });
  runtime.connect = async (_row, _signal, action) => action({ url: 'http://127.0.0.1:6006' }, AbortSignal.timeout(5000));
  const ctx = ctxFor([accountA, accountB]);

  const submitted = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'minimax-h3-ref2va',
    body: { prompt: '口播测试', image: 'face.png', audio: 'voice.mp3' },
  });
  assert.equal(submitted.status, 202);
  assert.equal(submitted.state, 'processing');
  assert.equal(submitted.remote, instanceA.uuid + ':prompt-ref-1');
  assert.equal(submitted.keepAliveMs, keepAliveMsFor(recipes.find(r => r.id === 'minimax-h3-ref2va')));

  const persistedJob = ctx.store.read('job-acc-a');
  assert.deepEqual(Object.keys(persistedJob).sort(), ['accountId', 'id', 'idle', 'instanceUuid', 'recipe', 'remote']);
  assert.equal(JSON.stringify(persistedJob).includes('ssh-secret'), false);

  // 模拟进程重启
  runtime.reset();

  const polling = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'minimax-h3-ref2va', task: true, remote: submitted.remote,
  });
  assert.equal(polling.status, 202);
  assert.equal(polling.keepAliveMs, undefined);
  assert.ok(tokens.every(value => value === tokenA));

  const other = await plugin().execute(ctx, {
    accountId: 'acc-b', model: 'minimax-h3-ref2va', task: true, remote: submitted.remote,
  });
  assert.equal(other.retryable, false);
  assert.equal(other.state, 'unknown');
  assert.equal(other.status, 404);

  completed = true;
  const done = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'minimax-h3-ref2va', task: true, remote: submitted.remote,
  });
  assert.equal(done.status, 200);
  assert.equal(done.state, 'succeeded');
  assert.equal(viewedFilename, 'h3-ref2va_00001-audio.mp4');
  assert.equal(ctx.store.read('job-acc-a'), null);
  assert.equal(powerOffCount, 1);
});

test('用户原本手动开机的 running 实例复用后不会被插件误关', async t => {
  withTemplateImage(t, { applicationUuid: '' });
  let powerOffCount = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = parseUrl(url);
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname === '/system_stats') return new Response('{}', { status: 200 });
      if (parsed.pathname === '/object_info') return Response.json(FULL_OBJECT_INFO);
      if (parsed.pathname === '/upload/image') return Response.json({ name: 'ref.png' });
      if (parsed.pathname === '/free') return new Response(null, { status: 200 });
      if (parsed.pathname === '/prompt') return Response.json({ prompt_id: 'p-manual' });
      if (parsed.pathname === '/history/p-manual') {
        return Response.json({
          'p-manual': {
            status: { completed: true, status_str: 'success' },
            outputs: { 9: { images: [{ filename: 'ok.png', subfolder: '', type: 'output' }] } },
          },
        });
      }
      if (parsed.pathname === '/view') return new Response(Buffer.from('png'), { status: 200 });
    }
    if (parsed.pathname.endsWith('/instance/pro/list')) return ok({ list: [{ ...instanceA, status: 'running' }], max_page: 1 });
    if (parsed.pathname.endsWith('/instance/pro/power_off')) {
      powerOffCount += 1;
      return ok(null);
    }
    throw new Error('unexpected ' + parsed.pathname);
  });
  runtime.connect = async (_row, _signal, action) => action({ url: 'http://127.0.0.1:6006' }, AbortSignal.timeout(5000));

  const ctx = ctxFor([accountA]);
  const res = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'qwen-image-edit', body: { prompt: '改背景', image: 'ref.png' },
  });
  assert.equal(res.status, 200);
  assert.equal(powerOffCount, 0);
});

test('重启恢复时若原实例已关机，返回 state=unknown 且禁止自动重提', async t => {
  withTemplateImage(t, { applicationUuid: '' });
  const stopped5090 = { ...instanceA, status: 'shutdown' };
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = parseUrl(url);
    if (parsed.pathname.endsWith('/instance/pro/list')) return ok({ list: [stopped5090], max_page: 1 });
    if (parsed.pathname.endsWith('/instance/pro/snapshot')) return ok(stopped5090);
    throw new Error('unexpected ' + parsed.pathname);
  });
  const ctx = ctxFor([accountA]);
  ctx.store.save('job-acc-a', {
    remote: instanceA.uuid + ':prompt-lost',
    id: 'prompt-lost',
    recipe: 'minimax-h3',
    accountId: 'acc-a',
    instanceUuid: instanceA.uuid,
    idle: 0,
  });
  const res = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'minimax-h3', task: true, remote: instanceA.uuid + ':prompt-lost',
  });
  assert.equal(res.retryable, false);
  assert.equal(res.state, 'unknown');
  assert.equal(res.body.code, 'AUTODL_TASK_INSTANCE_STOPPED');
  assert.throws(() => assertFailoverContract(res));
});

test('提交结果未知时返回 state=unknown 且禁止重试和切号', async t => {
  withTemplateImage(t, { applicationUuid: '' });
  let prompts = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = parseUrl(url);
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname === '/system_stats') return new Response('{}', { status: 200 });
      if (parsed.pathname === '/object_info') return Response.json(FULL_OBJECT_INFO);
      if (parsed.pathname === '/upload/image') return Response.json({ name: 'a.png' });
      if (parsed.pathname === '/free') return new Response(null, { status: 200 });
      if (parsed.pathname === '/prompt') {
        prompts += 1;
        throw new Error('socket hang up');
      }
    }
    if (parsed.pathname.endsWith('/instance/pro/list'))
      return ok({ list: [{ ...instanceA, status: 'running' }], max_page: 1 });
    throw new Error('unexpected ' + parsed.pathname);
  });
  runtime.connect = async (_row, _signal, action) => action({ url: 'http://127.0.0.1:6006' }, AbortSignal.timeout(5000));
  const ctx = ctxFor([accountA, accountB]);
  const response = await plugin().execute(ctx, {
    accountId: 'acc-a', model: 'minimax-h3',
    body: { prompt: '推进', image: 'data:image/png;base64,aaaa' },
  });
  assert.equal(prompts, 1);
  assert.equal(response.retryable, false);
  assert.equal(response.state, 'unknown');
  assert.notEqual(response.status, 429);
  assert.throws(() => assertFailoverContract(response));
});

test('模板解析、幂等脚本生成、configFor 与 failoverError 契约正确', () => {
  const owned = resolveImagePlan({ ...defaultTpl, image: { ...defaultTpl.image, applicationUuid: 'my-app-id' } }, []);
  assert.equal(owned.mode, 'owned-app');
  assert.equal(owned.requiresBootstrap, false);

  const fallback = resolveImagePlan({ ...defaultTpl, image: { ...defaultTpl.image, applicationUuid: '', privateImageUuid: '' } }, []);
  assert.equal(fallback.mode, 'fallback-app');
  assert.equal(fallback.applicationUuid, 'spcwDDc6XW');
  assert.equal(fallback.requiresBootstrap, true);

  const script = bootstrapScriptFor(defaultTpl);
  assert.match(script, /is_directml_enabled/);
  assert.match(script, /PRISMGATE_PROVISION_OK/);

  const evalRes = evaluateObjectInfo(defaultTpl, FULL_OBJECT_INFO);
  assert.equal(evalRes.verifiedModels.length, 4);

  assert.deepEqual(configFor({ config: { get: () => ({ idleAutoStopSec: 10, minBalance: 2, gpuSpecUuid: 'x' }) } }), {
    idleAutoStopSec: 10, minBalance: 2,
  });
  const built = pluginFactory({ provider: ({ id }) => ({ id }), failoverError });
  assert.equal(typeof built.execute, 'function');
});

test('内部前置环境检测：SSH 就绪与缺失均能准确反馈到 status 与账号信息中', async t => {
  t.after(() => setEnvProbe(null));
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = parseUrl(url);
    if (parsed.pathname.endsWith('/wallet/balance')) return ok({ assets: 5000, voucher_balance: 0, accumulate: 0 });
    if (parsed.pathname.endsWith('/instance/pro/list')) return ok({ list: [], max_page: 1 });
    throw new Error('unexpected ' + parsed.pathname);
  });

  setEnvProbe(async cmd => (cmd === 'ssh'
    ? { ok: true, name: 'ssh', version: 'OpenSSH_for_Windows_9.5p1', missing: false, error: null }
    : { ok: true, name: 'node', version: 'v22.14.0', missing: false, error: null }));
  const envOk = await checkLocalEnvironment({ force: true });
  assert.equal(envOk.ok, true);
  assert.equal(envOk.ssh.version, 'OpenSSH_for_Windows_9.5p1');

  const ctx = ctxFor([accountA]);
  const stOk = await plugin().status(ctx);
  assert.equal(stOk.environment.ok, true);
  const infoOk = await plugin().readAccountInfo(ctx, { accountId: 'acc-a' });
  assert.match(infoOk.note, /环境：SSH 就绪（OpenSSH_for_Windows_9\.5p1）/);

  setEnvProbe(async cmd => (cmd === 'ssh'
    ? { ok: false, name: 'ssh', version: null, missing: true, error: '未找到命令 ssh' }
    : { ok: false, name: 'node', version: null, missing: true, error: '未找到命令 node' }));
  const envMiss = await checkLocalEnvironment({ force: true });
  assert.equal(envMiss.ok, false);
  const stMiss = await plugin().status(ctx);
  assert.equal(stMiss.environment.ok, false);
  const infoMiss = await plugin().readAccountInfo(ctx, { accountId: 'acc-a' });
  assert.match(infoMiss.note, /未检测到 OpenSSH/);
});

test('账号指标与模型目录使用通用字段，显卡去重且排除无卡实例', async t => {
  t.after(() => setEnvProbe(null));
  setEnvProbe(async name => ({ name, ok: true, version: 'mock' }));
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname } = parseUrl(url);
    if (pathname.endsWith('/wallet/balance')) return ok({ assets: 5000, voucher_balance: 0, accumulate: 0 });
    if (pathname.endsWith('/instance/pro/list')) return ok({ list: [
      { uuid: 'online-a', status: 'running', gpu_name: 'RTX 5090' },
      { uuid: 'offline-b', status: 'shutdown', gpu_name: 'RTX 5090' },
      { uuid: 'offline-c', status: 'shutdown', gpu_name: 'A100' },
      { uuid: 'offline-d', status: 'shutdown', gpu_name: 'T4', gpu_num: 0 },
    ], max_page: 1 });
    throw new Error('unexpected ' + pathname);
  });
  const ctx = ctxFor([accountA]);
  const provider = plugin();
  const info = await provider.readAccountInfo(ctx, { accountId: accountA.id });
  for (const key of ['eligibleGpus', 'runtimeCount', 'computeUnits', 'unitsPerHour']) assert.ok(!(key in info), key);
  assert.deepEqual(info.metrics.map(m => [m.label, m.value]), [['在线实例', 1], ['已关机实例', 3]]);
  assert.match(info.note, /显卡型号：RTX 5090、A100；/);
  for (const models of [provider.discoverModels(ctx, accountA), await provider.models(ctx), await provider.models(ctxFor([]))]) {
    assert.equal(models.length, 4);
    for (const model of models) {
      assert.equal(model.requiredTier, 'RTX 5090 32GB');
      assert.ok(!('computeTier' in model));
    }
  }
});
