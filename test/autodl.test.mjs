import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { mkdirSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createProInstance, getWalletBalance } from '../autodl-api.mjs';
import pluginFactory, { configFor, readAccountInfo } from '../index.mjs';
import { normalizeHfMirror, sshEnvironment, sshFailure, stderrTail, withSshTunnel } from '../inference.mjs';

const manifest = JSON.parse(readFileSync(new URL('../prism-plugin.json', import.meta.url), 'utf8'));
const account = { id: 'example', apiKey: 'fake-developer-token' };
const request = { model: 'qwen-image-edit', prompt: '山中雨夜', image: 'reference.png' };
const instance = { uuid: '12345678-aaaa-bbbb-cccc-123456789012', gpu_name: 'RTX 4090D', price: 1250 };
const context = entries => ({ store: { read: key => entries[key] } });
const createPlugin = () => pluginFactory({ provider: ({ id }) => ({ id }) });
const ok = data => Response.json({ code: 'success', data });
const media = () => Response.json({ data: [{ url: 'https://inference.example/image.png' }] });

test('清单声明 11 项标准配置、选项和默认值', async () => {
  const fields = Object.fromEntries(manifest.configSchema.map(field => [field.key, field]));
  assert.deepEqual(Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.default])), {
    executionMode: 'auto', instanceUuid: '', idleAutoStopSec: 300, minBalance: 1, autoCreate: true,
    gpuSpecUuid: '5090-p', imageUuid: '', transport: 'ssh', quantization: 'INT8', hfMirror: 'https://hf-mirror.com',
    keyOnly: false,
  });
  assert.equal(fields.autoCreate.label, '无匹配实例时自动创建新机');
  assert.equal(fields.gpuSpecUuid.type, 'select');
  assert.deepEqual(fields.gpuSpecUuid.options.map(o => o.value),
    ['5090-p', '4090D', 'v-48g', 'v-32g-p', 'pro6000-p', 'h800', 'v-48g-350w']);
  assert.equal(manifest.accountPrompt.title, '添加 AutoDL 账号');
  assert.equal(manifest.accountPrompt.hideBaseUrl, true);
  assert.equal(manifest.accountPrompt.extraFields[0].key, 'instanceUuid');
  assert.deepEqual(fields.executionMode.options.map(o => o.value), ['reuse-only', 'auto', 'http-direct']);
  assert.deepEqual(fields.transport.options.map(o => o.value), ['ssh', 'http']);
  assert.deepEqual(fields.quantization.options.map(o => o.value), ['INT8', 'GGUF', 'FP8']);
  assert.equal(fields.idleAutoStopSec.min, 0);
  assert.equal(fields.idleAutoStopSec.max, 86400);
  if (process.env.PG_AUTODL_SDK_VALIDATION) {
    const { validateConfigSchema, codeFiles } = await import(pathToFileURL(process.env.PG_AUTODL_SDK_VALIDATION));
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(validateConfigSchema(manifest.configSchema), manifest.configSchema);
    assert.ok(codeFiles(pkg, manifest).includes(manifest.entry));
  }
});

test('旧配置保留逐级覆盖，标准配置可覆盖旧配置', () => {
  const ctx = context({ 'autodl-config': {
    instanceUuid: 'global', minBalance: 2, imageUuid: 'image', gpuSpecUuid: 'gpu',
    recipes: { flux: { instanceUuid: 'recipe', idleAutoStopSec: 50 } },
    accounts: { example: { instanceUuid: 'account', recipes: { flux: { instanceUuid: 'specific' } } } },
  } });
  const recipe = { id: 'flux' };
  assert.equal(configFor(ctx, account, recipe).instanceUuid, 'specific');
  assert.equal(configFor(ctx, account, recipe).minBalance, 2);
  assert.equal(configFor(ctx, account, recipe).idleAutoStopSec, 50);
  assert.equal(configFor(ctx, account, recipe).autoCreate, undefined);
  assert.equal(configFor(context({}), account, recipe).autoCreate, true);
  assert.equal(configFor(context({}), account, recipe).gpuSpecUuid, '5090-p');
  assert.equal(configFor(context({ 'plugin-config/autodl': { instanceUuid: 'global-uuid' } }),
    { ...account, meta: { instanceUuid: '  account-uuid  ' } }, recipe).instanceUuid, 'account-uuid');
  const storeConfig = context({
    'autodl-config': ctx.store.read('autodl-config'),
    'plugin-config/autodl': { instanceUuid: '', autoCreate: false, executionMode: 'reuse-only' },
  });
  assert.equal(configFor(storeConfig, account, recipe).instanceUuid, '');
  assert.equal(configFor(storeConfig, account, recipe).executionMode, 'reuse-only');
  assert.equal(configFor({ ...storeConfig, getConfig: () => ({ executionMode: 'http-direct' }) },
    account, recipe).executionMode, 'http-direct');
  assert.equal(configFor({
    ...storeConfig,
    getConfig: () => ({ executionMode: 'http-direct' }),
    config: { get: () => ({ executionMode: 'reuse-only' }) },
  }, account, recipe).executionMode, 'reuse-only');
});

test('仅复用模式不会唤醒、建机或创建企业部署', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /\/instance\/pro\/list$/);
    return ok([{ ...instance, status: 'shutdown' }, { ...instance, uuid: 'other', status: 'running', gpu_name: 'RTX 3060' }]);
  });
  const ctx = context({
    'ext-accounts/autodl': [account],
    'autodl-config': { deployment: { enabled: true }, autoCreate: true, gpuSpecUuid: 'gpu', imageUuid: 'image' },
    'plugin-config/autodl': { executionMode: 'reuse-only' },
  });
  const response = await createPlugin().execute(ctx, request);
  assert.equal(response.status, 409);
  assert.equal(response.body.error, '当前为「仅复用开机实例」模式，未发现运行中的匹配 GPU 实例（未触发开机计费）');
  assert.equal(fetch.mock.callCount(), 1);
});

test('仅复用模式可用短 UUID 绑定在线实例且拒绝歧义', async t => {
  const rows = [{ ...instance, status: 'running', custom_service_url: 'https://inference.example' }];
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/instance/pro/list')) return ok(rows);
    if (url.endsWith('/system_stats')) return new Response(null, { status: 404 });
    assert.equal(url, 'https://inference.example/v1/images/generations');
    return media();
  });
  const ctx = context({
    'ext-accounts/autodl': [account],
    'plugin-config/autodl': { executionMode: 'reuse-only', transport: 'http', instanceUuid: '12345678', idleAutoStopSec: 0 },
  });
  assert.equal((await createPlugin().execute(ctx, request)).status, 200);
  assert.equal(fetch.mock.callCount(), 3);
  rows.push({ ...instance, uuid: '12345678-other', status: 'shutdown' });
  const response = await createPlugin().execute(ctx, request);
  assert.equal(response.status, 400);
  assert.match(response.body.error, /短 UUID 匹配到多台/);
  assert.equal(fetch.mock.callCount(), 4);
});

test('仅直连 HTTP 模式拒绝开发者地址，既有自定义地址仍可用', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/system_stats')) return new Response(null, { status: 404 });
    assert.equal(url, 'https://inference.example/v1/images/generations');
    assert.equal(options.headers.Authorization, 'Bearer service-secret');
    return media();
  });
  const direct = { ...account, baseUrl: 'https://inference.example/v1', apiKey: 'service-secret' };
  const standard = { 'plugin-config/autodl': { executionMode: 'http-direct' } };
  assert.equal((await createPlugin().execute(context({ ...standard, 'ext-accounts/autodl': [account] }), request)).status, 400);
  assert.equal((await createPlugin().execute(context({ ...standard, 'ext-accounts/autodl': [direct] }), request)).status, 200);
  assert.equal((await createPlugin().execute(context({ 'ext-accounts/autodl': [direct] }), request)).status, 200);
  assert.equal(fetch.mock.callCount(), 4);
});

test('余额低于安全水位时拒绝唤醒关机实例', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/instance/pro/list')) return ok([{ ...instance, status: 'shutdown' }]);
    assert.match(url, /\/wallet\/balance$/);
    return ok({ assets: 999, voucher_balance: 100000 });
  });
  const ctx = context({ 'ext-accounts/autodl': [account] });
  const response = await createPlugin().execute(ctx, request);
  assert.equal(response.status, 429);
  assert.equal(response.retryable, true);
  assert.equal(response.cooldownScope, 'account');
  assert.equal(response.retryAfterMs, 300000);
  assert.equal(response.body.code, 'AUTODL_LOW_BALANCE');
  assert.equal(fetch.mock.callCount(), 2);
});

test('账户查询只读，显示两种实例状态、GPU、短 UUID 和时价', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/instance/pro/list')) return ok([
      { ...instance, status: 'running', root_password: 'sensitive' },
      { ...instance, uuid: '87654321-other', status: 'shutdown', price: undefined },
    ]);
    assert.match(url, /\/wallet\/balance$/);
    return ok({ assets: 1250, voucher_balance: 2000, accumulate: 3500 });
  });
  const info = await readAccountInfo(context({ 'plugin-config/autodl': { minBalance: 2 } }), { account });
  assert.equal(info.runtimeCount, 1);
  assert.equal(info.quotaState, 'low');
  assert.match(info.note, /余额 ¥1.25，代金券 ¥2，累计消费 ¥3.5/);
  assert.match(info.note, /在线 1 台 \(RTX 4090D · 12345678 · ¥1.25\/小时\)/);
  assert.match(info.note, /已关机 1 台 \(RTX 4090D · 87654321 · 时价未知\)/);
  assert.equal(info.instances[0].uuid, instance.uuid);
  assert.equal(info.creditsLabel, '余额');
  assert.equal(info.creditsCurrency, '¥');
  assert.equal(info.identityMissingHint, '未识别当前 AutoDL 账号');
  assert.doesNotMatch(JSON.stringify(info), /sensitive/);
  assert.equal(fetch.mock.callCount(), 2);
});

test('Hugging Face 仅接受 HTTPS 域名', () => {
  for (const endpoint of ['http://mirror.example', 'https://user:pass@mirror.example', 'https://mirror.example/path',
    'https://mirror.example?q=abc', 'https://mirror.example#abc', 'https://mirror.example:443',
    'https://mirror.example/\n', 'https://mirror.example\\x', 'https://127.0.0.1', 'https://-bad.example',
    "https://mirror.example'; import os", null]) {
    assert.throws(() => normalizeHfMirror(endpoint), { code: 'AUTODL_CONFIG' });
  }
  assert.equal(normalizeHfMirror('https://Mirror.example/'), 'https://mirror.example');
  assert.equal(normalizeHfMirror(''), 'https://huggingface.co');

});

test('SSH 诊断只保留最新 8 KiB、提取最后关键行并屏蔽凭据', () => {
  const stderr = stderrTail();
  stderr.append(Buffer.from('Connection refused\n' + 'z'.repeat(8192)));
  stderr.append(Buffer.from('\nModuleNotFoundError: missing module\nRuntimeError: CUDA out of '));
  stderr.append(Buffer.from('memory\nBearer abc.secret Token another-key'));
  assert.equal(Buffer.byteLength(stderr.read()), 8192);
  assert.ok(!stderr.read().includes('Connection refused'));
  assert.equal(sshFailure(1, stderr.read()).label, 'CUDA out of memory');
  const cases = [
    ['ModuleNotFoundError: Bearer eyJcredential', 'ModuleNotFoundError'],
    ['Permission denied, Token abc123', 'Permission denied'],
    ['HfHubHTTPError: 401 Client Error: https://abc123@example.com', 'GatedRepoError / HTTP 401'],
    ['GatedRepoError: Private repo', 'GatedRepoError / HTTP 401'],
    ['ssh: connect to host abc123 port 22: Connection timed out', 'Connection timed out'],
    ['ssh_password=abc123 ssh-rsa public-key\n-----BEGIN OPENSSH PRIVATE KEY-----\nprivate-bytes\n-----END OPENSSH PRIVATE KEY-----', 'SSH'],
  ];
  for (const [output, label] of cases) {
    const summary = sshFailure(255, output, ['abc123']);
    assert.equal(summary.label, label);
    assert.doesNotMatch(JSON.stringify(summary), /abc123|private-bytes|public-key|eyJcredential/);
  }
});

test('SSH 非零退出同时返回脱敏中文错误和记录诊断摘要', async t => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const row = { sshHost: 'worker.autodl.com', sshPort: 22, sshUser: 'root', sshPassword: 'fake-ssh-password' };
  child.kill = () => {};
  const spawn = t.mock.method(childProcess, 'spawn', (cmd, args, options) => {
    assert.equal(cmd, 'ssh');
    assert.equal(options.windowsHide, true);
    assert.ok(args.includes('-N'));
    assert.match(args[args.indexOf('-L') + 1], /^127\.0\.0\.1:\d+:127\.0\.0\.1:8188$/);
    assert.ok(!args.includes(row.sshPassword));
    assert.equal(options.env.PRISMGATE_AUTODL_PASSWORD, row.sshPassword);
    queueMicrotask(() => {
      child.stderr.end('Permission denied: fake-ssh-password, Authorization: Bearer fake-token');
      child.emit('close', 255);
    });
    return child;
  });
  const error = t.mock.method(console, 'error', () => {});
  syncBuiltinESMExports();
  try {
    await assert.rejects(withSshTunnel(row, {}, AbortSignal.timeout(2000), 'fake-token', () => assert.fail()),
      { code: 'AUTODL_SSH_CONNECT', message: /权限不足.*Permission denied/ });
    assert.equal(error.mock.callCount(), 1);
    const [summary] = error.mock.calls[0].arguments;
    assert.match(summary, /退出码 255.*Permission denied/);
    assert.doesNotMatch(summary, /fake-ssh-password|fake-token/);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Windows OpenSSH 保留所需系统变量并过滤其他环境凭据', () => {
  const env = sshEnvironment({ Path: 'D:\\Apps', ProgramData: 'D:\\Shared', SECRET: 'test' }, 'win32');
  assert.equal(env.PATH, 'D:\\Apps');
  assert.equal(env.PROGRAMDATA, 'D:\\Shared');
  assert.equal(env.SECRET, undefined);
  const fallback = sshEnvironment({ SystemRoot: 'D:\\Windows' }, 'win32');
  assert.equal(fallback.PROGRAMDATA, 'D:\\ProgramData');
  assert.equal(fallback.PATH, 'D:\\Windows\\System32\\OpenSSH');
});

test('SSH askpass 可从空格、中文、百分号和井号路径加载', () => {
  const root = mkdtempSync(fileURLToPath(new URL('../.askpass-test-', import.meta.url)));
  try {
    const dir = join(root, 'SSH 中文 100% #验证');
    mkdirSync(dir);
    const helper = join(dir, 'ssh-askpass.mjs');
    copyFileSync(new URL('../ssh-askpass.mjs', import.meta.url), helper);
    const result = spawnSync(process.execPath, ['root password:'], {
      env: {
        SSH_ASKPASS: process.execPath, PRISMGATE_AUTODL_PASSWORD: 'fake-password',
        NODE_OPTIONS: '--import=' + pathToFileURL(helper).href, ELECTRON_RUN_AS_NODE: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'fake-password\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AutoDL 限流和无库存使用标准账号级故障转移', async t => {
  let unavailable = 'rate';
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/list')) return unavailable === 'rate'
      ? Response.json({ message: 'rate limit' }, { status: 429 }) : ok([]);
    if (url.endsWith('/balance')) return ok({ assets: 10000 });
    assert.match(url, /\/create$/);
    return Response.json({ message: 'out of stock' }, { status: 409 });
  });
  const ctx = context({
    'ext-accounts/autodl': [account],
    'plugin-config/autodl': { autoCreate: true, imageUuid: 'comfy', gpuSpecUuid: '4090D' },
  });
  const plugin = createPlugin();
  for (const [value, code] of [['rate', 'AUTODL_RATE_LIMITED'], ['stock', 'AUTODL_NO_STOCK']]) {
    unavailable = value;
    const response = await plugin.execute(ctx, request);
    assert.equal(response.status, 429);
    assert.equal(response.retryable, true);
    assert.equal(response.cooldownScope, 'account');
    assert.equal(response.body.code, code);
  }
});

test('模型权限仅授予钱包校验成功的账号，暂停、直连与无效凭证不能借用权限', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.headers.Authorization]);
    return options.headers.Authorization === account.apiKey ? ok({ assets: 0 }) : Response.json({ code: 'InvalidToken' });
  });
  const ctx = context({ 'ext-accounts/autodl': [account, { id: 'bad', apiKey: 'expired' },
    { ...account, id: 'paused' }, { ...account, id: 'direct', baseUrl: 'https://example.org' }] });
  const plugin = createPlugin();
  const models = await plugin.models(ctx, { pausedAccountIds: ['paused'] });
  assert.deepEqual(calls, [account.apiKey, 'expired'].map(key => ['https://api.autodl.com/api/v1/dev/wallet/balance', key]));
  assert.equal(models.length, 3);
  for (const model of models) {
    assert.equal(model.source, 'live');
    assert.deepEqual(model.accountIds, [account.id]);
  }
  for (const accountId of ['bad', 'missing', 'direct'])
    assert.ok((await plugin.models(ctx, { accountId })).every(model => model.source === 'capability'));
});

test('endpoint 选择指定账号并交回插件执行，不向网关传递开发者 Token', () => {
  const plugin = createPlugin();
  const entries = { 'ext-accounts/autodl': [account, { ...account, id: 'off', enabled: false },
    { ...account, id: 'web', mode: 'web' }, { ...account, id: 'second', revision: 'r2' }] };
  const ctx = context(entries);
  assert.deepEqual(plugin.endpoint(ctx, { accountId: 'second' }),
    { execution: 'plugin', mode: 'web', baseUrl: 'https://api.autodl.com', accountId: 'second', revision: 'r2' });
  for (const accountId of ['off', 'web', 'missing']) assert.throws(() => plugin.endpoint(ctx, { accountId }));
  entries.stopped = true;
  assert.throws(() => plugin.endpoint(ctx));
});

test('仅建机权限错误提示实名认证与容器实例 Pro 权限，保留业务码和原文并隐藏凭证', async t => {
  let msg = '无当前资源访问权限';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 'BadRequest', msg }));
  await assert.rejects(createProInstance(account.apiKey, {}), {
    code: 'AUTODL_CREATE_FORBIDDEN', status: 403,
    message: /个人实名认证并开通「容器实例 Pro」权限（平台返回：BadRequest · 无当前资源访问权限）.*手动开机 4090D.*自动连接复用/,
  });
  await assert.rejects(getWalletBalance(account.apiKey), { code: 'AUTODL_API_ERROR', message: /BadRequest · 无当前资源访问权限/ });
  msg = '镜像无效 ' + account.apiKey;
  await assert.rejects(createProInstance(account.apiKey, {}), err => {
    assert.match(err.message, /BadRequest · 镜像无效/);
    assert.doesNotMatch(err.message, /fake-developer-token|容器实例 Pro/);
    return true;
  });
});

test('账号 meta.instanceUuid 优先绑定，5090 实例不被 GPU 名拒绝', async t => {
  const bound = {
    uuid: '5090abcd-1111-2222-3333-444444444444', gpu_name: 'RTX 5090', gpu_num: 1,
    status: 'running', custom_service_url: 'https://inference.example',
  };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/instance/pro/list')) return ok([
      bound, { ...instance, status: 'running', custom_service_url: 'https://other.example' },
    ]);
    if (url.endsWith('/system_stats')) return new Response(null, { status: 404 });
    assert.equal(url, 'https://inference.example/v1/images/generations');
    return media();
  });
  const ctx = context({
    'ext-accounts/autodl': [{ ...account, meta: { instanceUuid: '5090abcd' } }],
    'plugin-config/autodl': { transport: 'http', idleAutoStopSec: 0, instanceUuid: instance.uuid },
  });
  assert.equal((await createPlugin().execute(ctx, request)).status, 200);
});

test('绑定实例不存在时返回 AUTODL_BOUND_INSTANCE_NOT_FOUND 且不建机', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/instance/pro/list')) return ok([{ ...instance, status: 'running' }]);
    assert.fail('绑定实例缺失时不应继续请求 ' + url);
  });
  const ctx = context({
    'ext-accounts/autodl': [{ ...account, meta: { instanceUuid: 'missing-uuid' } }],
    'plugin-config/autodl': { autoCreate: true, imageUuid: 'comfy', gpuSpecUuid: '5090-p' },
  });
  const response = await createPlugin().execute(ctx, request);
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'AUTODL_BOUND_INSTANCE_NOT_FOUND');
  assert.match(response.body.error, /绑定的 Pro 实例（missing-uuid）已不存在或已释放/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('未绑定实例时按默认 5090-p 自动建机', async t => {
  let created;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.endsWith('/instance/pro/list')) return ok([]);
    if (url.endsWith('/wallet/balance')) return ok({ assets: 10000 });
    if (url.endsWith('/create')) {
      created = JSON.parse(opts.body);
      return Response.json({ message: 'out of stock' }, { status: 409 });
    }
    assert.fail('未预期的请求 ' + url);
  });
  const ctx = context({
    'ext-accounts/autodl': [account],
    'plugin-config/autodl': { imageUuid: 'short-drama-image' },
  });
  const response = await createPlugin().execute(ctx, request);
  assert.equal(created.gpu_spec_uuid, '5090-p');
  assert.equal(created.image_uuid, 'short-drama-image');
  assert.equal(response.status, 429);
  assert.equal(response.body.code, 'AUTODL_NO_STOCK');
});

test('登录与列出账号时完整保留并透传 account.meta', async () => {
  const store = { 'ext-accounts/autodl': [] };
  const ctx = {
    store: {
      read: key => store[key],
      save: (key, value) => { store[key] = value; },
    },
  };
  const plugin = pluginFactory({
    provider: () => ({
      id: 'autodl',
      async accounts(ctx, op, args = {}) {
        const list = ctx.store.read('ext-accounts/autodl') || [];
        if (op === 'login') {
          list.push({
            id: 'acct-1', label: args.label, apiKey: args.apiKey, baseUrl: args.baseUrl, enabled: true,
          });
          ctx.store.save('ext-accounts/autodl', list);
          return { status: 'success' };
        }
        if (op === 'accounts') {
          return list.filter(item => item.mode !== 'web').map(item => ({
            id: item.id, label: item.label, enabled: true, status: 'ok',
          }));
        }
        throw Error('unsupported');
      },
    }),
  });
  await plugin.accounts(ctx, 'login', {
    label: 'cathy', apiKey: 'token-1', instanceUuid: '  5090abcd  ',
  });
  assert.deepEqual(store['ext-accounts/autodl'][0].meta, { instanceUuid: '5090abcd' });
  const rows = await plugin.accounts(ctx, 'accounts');
  assert.deepEqual(rows[0].meta, { instanceUuid: '5090abcd' });
});

test('多账号余额不足时返回可轮转的账号级 429', async t => {
  const poor = { id: 'poor', apiKey: 'poor-token' };
  const rich = { id: 'rich', apiKey: 'rich-token' };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.endsWith('/instance/pro/list')) return ok([{ ...instance, status: 'shutdown' }]);
    if (url.endsWith('/wallet/balance')) {
      return ok({ assets: opts.headers.Authorization === poor.apiKey ? 100 : 10000 });
    }
    if (url.endsWith('/system_stats')) return new Response(null, { status: 404 });
    if (url.includes('/power_on')) return ok({});
    assert.equal(url, 'https://inference.example/v1/images/generations');
    return media();
  });
  const plugin = createPlugin();
  const poorCtx = context({
    'ext-accounts/autodl': [poor, rich],
    'plugin-config/autodl': { minBalance: 1 },
  });
  const first = await plugin.execute(poorCtx, { ...request, accountId: poor.id });
  assert.equal(first.status, 429);
  assert.equal(first.retryable, true);
  assert.equal(first.cooldownScope, 'account');
  assert.equal(first.body.code, 'AUTODL_LOW_BALANCE');
});
