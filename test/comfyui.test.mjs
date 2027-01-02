import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import pluginFactory from '../index.mjs';
import { autogrowPort, prepareInputs, workflow } from '../comfy-workflows.mjs';
import { readComfy } from '../comfyui.mjs';

const recipes = JSON.parse(readFileSync(new URL('../recipes.json', import.meta.url), 'utf8'));
const [h3, qwen, wan] = recipes;
const account = { id: 'main', apiKey: 'test-token' };
const instance = { uuid: 'gpu-instance', gpu_name: 'RTX 4090D', status: 'running',
  custom_service_url: 'https://comfy.example', started_at: '2027-01-01T01:00:00Z' };
const entries = (rows = [account], config = {}) => ({
  'ext-accounts/autodl': rows, 'plugin-config/autodl': config,
});
const context = values => ({ store: { read: key => values[key], save: (key, value) => { values[key] = value; } } });
const createPlugin = () => pluginFactory({ provider: ({ id }) => ({ id, power: async () => ({}) }) });
const ok = data => Response.json({ code: 'success', data });
const referenceSchema = {
  input: { optional: { ref_images: ['AUTOGROW', { template: {
    prefix: 'ref_image_', min: 0, max: 9, input: { required: { ref_image: ['IMAGE', {}] } },
  } }] }, required: {
    ref_audios: ['AUTOGROW', { template: { names: ['sound0', 'sound1'], min: 0,
      input: { optional: { field: ['AUDIO', {}] } } } }],
  } },
};
const readyVideo = { status: { completed: true, status_str: 'success' }, outputs: {
  12: { images: [{ filename: 'output.mp4', subfolder: 'prismgate', type: 'output' }] },
} };
const find = (graph, type) => Object.values(graph).find(node => node.class_type === type);

test('只暴露三个原子模型，保留两条 H3 路径及授权和硬件元数据', async t => {
  t.mock.method(globalThis, 'fetch', async () => ok({ assets: 1000 }));
  const models = await createPlugin().models(context(entries()));
  assert.deepEqual(models.map(r => [r.id, r.category, r.async, r.license, r.minRamGb, r.blockedRegions]), [
    ['minimax-h3', 'video', true, 'MiniMax-H3-Community', 64, ['US', 'EU', 'UK', 'KR']],
    ['qwen-image-edit', 'image', false, 'Apache-2.0', 48, []],
    ['wan2.2-i2v-a14b', 'video', true, 'Apache-2.0', 48, []],
  ]);
  assert.ok(models.every(r => r.adapter === 'comfyui' && r.minVramGb === 24 && r.computeTier.includes('4090D')));
  assert.equal(h3.loraVersion, 'v1.2');
  assert.equal(h3.maxDurationSec, 12);
  assert.equal(h3.referenceSteps, 8);
  assert.ok(models.every(r => r.steps === 4));
});

test('AUTOGROW 解析 v3 前缀、显式模板名称和已展平端口', () => {
  assert.equal(autogrowPort(referenceSchema, 'ref_images', 'IMAGE'), 'ref_images.ref_image_0');
  assert.equal(autogrowPort(referenceSchema, 'ref_audios', 'AUDIO'), 'ref_audios.sound0');
  const flat = { input: { optional: { 'ref_images.image0': ['IMAGE', {}], 'ref_audios.audio0': ['AUDIO', {}] } } };
  assert.equal(autogrowPort(flat, 'ref_images', 'IMAGE'), 'ref_images.image0');
  assert.equal(autogrowPort(flat, 'ref_audios', 'AUDIO'), 'ref_audios.audio0');
  assert.throws(() => autogrowPort(flat, 'ref_images', 'AUDIO'), { code: 'AUTODL_COMFY_SCHEMA' });
});

test('四条工作流固定正确的权重、步数和媒体约束', () => {
  for (const alias of ['audio', 'ref_audio', 'reference_audio']) {
    const p = prepareInputs(h3, { prompt: '讲解', image: 'ref.png', [alias]: 'voice.wav', duration: 12 });
    const graph = workflow(h3, p, 'INT8', referenceSchema, 11);
    assert.equal(graph['233'].inputs.image, 'ref.png');
    assert.equal(graph['155'].inputs.audio, 'voice.wav');
    assert.equal(graph['155'].inputs.duration, 12);
    assert.equal(graph['187'].inputs.text, '讲解');
    assert.equal(graph['124'].inputs.steps, 8);
    assert.equal(graph['129'].inputs.noise_seed, 11);
    assert.equal(graph['202'].inputs['自定义宽'], 640);
    assert.equal(graph['202'].inputs['自定义高'], 640);
  }
  assert.throws(() => prepareInputs(h3, { prompt: '讲解', audio: 'voice.wav', duration: 12.1 }), { status: 400 });
  const p = prepareInputs(h3, { prompt: '转场', first_frame: 'start.png', last_frame: 'end.png', steps: 6 });
  const graph = workflow(h3, p, 'FP8', undefined, 22);
  assert.equal(graph['114'].inputs.image, 'start.png');
  assert.equal(graph['144'].inputs.image, 'end.png');
  assert.deepEqual(graph['139'].inputs.last_frame, ['144', 0]);
  assert.equal(graph['139'].inputs.prompt, '转场');
  assert.equal(graph['133'].inputs.steps, 6);
  assert.equal(graph['137'].inputs.noise_seed, 22);
  const noLast = workflow(h3, prepareInputs(h3, { prompt: '转场', first_frame: 'start.png' }), 'INT8', undefined, 7);
  assert.equal(noLast['144'], undefined);
  assert.equal(noLast['139'].inputs.last_frame, undefined);
  assert.equal(noLast['133'].inputs.steps, 25);
  const qwenGraph = workflow(qwen, prepareInputs(qwen, { prompt: '改背景', image: 'ref.png' }), undefined, undefined, 33);
  assert.equal(qwenGraph['1'].inputs.image, 'ref.png');
  assert.equal(qwenGraph['9'].inputs.prompt, '改背景');
  assert.equal(qwenGraph['2'].inputs.scale_to_length, 1024);
  assert.equal(qwenGraph['12'].inputs.steps, 4);
  assert.equal(qwenGraph['12'].inputs.seed, 33);
  const wanGraph = workflow(wan, prepareInputs(wan, { prompt: '推镜', image: 'ref.png', duration: 6 }), undefined, undefined, 44);
  assert.equal(wanGraph['145'].inputs.image, 'ref.png');
  assert.equal(wanGraph['119'].inputs.text, '推镜');
  assert.equal(wanGraph['144'].inputs.value, 640);
  assert.equal(wanGraph['153'].inputs.Number, '6');
  assert.equal(wanGraph['160'].inputs.value, 8);
  assert.equal(wanGraph['132'].inputs.seed, 44);
  assert.equal(wanGraph['142'].inputs.seed, 45);
  assert.equal(find(wanGraph, 'VHS_VideoCombine').inputs.audio, undefined);
  assert.throws(() => prepareInputs(wan, { prompt: '推镜', audio: 'voice.wav' }), { status: 400 });
});

test('托管 GPU 提交前执行 /free，保留租约，异步轮询完成后关机', async t => {
  const methods = [];
  let interval = 0;
  let started = false;
  const child = Object.assign(new EventEmitter(), {
    connected: true, unref() {},
    send(message, cb) {
      cb?.(null);
      if (message) queueMicrotask(() => this.emit('message', 'ready'));
    },
  });
  const fork = t.mock.method(childProcess, 'fork', () => child);
  syncBuiltinESMExports();
  t.after(() => { fork.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { pathname, hostname } = new URL(url);
    methods.push(pathname);
    if (hostname === 'api.autodl.com') {
      assert.equal(opts.headers.Authorization, account.apiKey);
      if (pathname.endsWith('/list')) return ok([{ ...instance, status: started ? 'running' : 'shutdown' }]);
      if (pathname.endsWith('/balance')) return ok({ assets: 5000 });
      if (pathname.endsWith('/power_on')) { started = true; return ok({}); }
      if (pathname.endsWith('/power_off')) { started = false; return ok({}); }
    }
    assert.equal(opts.headers.Authorization, 'Bearer inference-secret');
    if (pathname === '/system_stats') return Response.json({});
    if (pathname === '/object_info/MiniMaxH3ReferenceToVideo')
      return Response.json({ MiniMaxH3ReferenceToVideo: referenceSchema });
    if (pathname === '/upload/image') {
      assert.ok(opts.body instanceof FormData);
      assert.equal(opts.body.get('image').type, 'audio/wav');
      return Response.json({ name: 'voice.wav', subfolder: '', type: 'input' });
    }
    if (pathname === '/free') {
      assert.equal(opts.method, 'POST');
      assert.deepEqual(JSON.parse(opts.body), { unload_models: true, free_memory: true });
      return new Response(null, { status: 200 });
    }
    if (pathname === '/prompt') {
      assert.equal(methods.at(-2), '/free');
      const { prompt } = JSON.parse(opts.body);
      assert.match(find(prompt, 'UNETLoader').inputs.unet_name, /ref2va.*int8_convrot/);
      assert.equal(prompt['155'].inputs.audio, 'voice.wav');
      assert.equal(prompt['233'].inputs.image, 'portrait.png');
      assert.equal(find(prompt, 'BasicScheduler').inputs.steps, 8);
      return Response.json({ prompt_id: 'prompt-1' });
    }
    if (pathname === '/history/prompt-1') return Response.json(interval++ ? { 'prompt-1': readyVideo } : {});
    assert.equal(pathname, '/view');
    assert.equal(new URL(url).searchParams.get('filename'), 'output.mp4');
    return new Response('mp4');
  });
  const ctx = context(entries([account, { ...account, id: 'other' }], {
    transport: 'http', inferenceKey: 'inference-secret', idleAutoStopSec: 0,
  }));
  const plugin = createPlugin();
  const req = { model: h3.id, accountId: account.id, runId: 'run-1',
    body: { prompt: '主持人口播', reference_image: 'portrait.png', audio: 'data:audio/wav;base64,AAAA', duration: 12 } };
  const first = await plugin.execute(ctx, req);
  assert.deepEqual(first, { status: 202, remote: 'gpu-instance:prompt-1', state: 'processing', body: { status: 'processing' } });
  assert.deepEqual(await plugin.execute(ctx, req), first);
  assert.equal(started, true);
  assert.equal(methods.filter(path => path === '/prompt').length, 1);
  const poll = { model: h3.id, task: true, remote: first.remote, accountId: account.id };
  const mismatch = await plugin.execute(ctx, { ...poll, accountId: 'other' });
  assert.equal(mismatch.retryable, false);
  assert.equal(mismatch.status, 404);
  assert.equal((await plugin.execute(ctx, poll)).state, 'processing');
  assert.equal(started, true);
  assert.equal(methods.filter(path => path.endsWith('/list')).length, 2);
  const output = await plugin.execute(ctx, poll);
  assert.equal(output.state, 'succeeded');
  assert.equal(output.body.videos[0], 'data:video/mp4;base64,bXA0');
  assert.equal(started, false);
  assert.equal(methods.at(-1).endsWith('/power_off'), true);
});

test('独立 ComfyUI 直连同步返回 Qwen 图片', async t => {
  const paths = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname === '/prompt') return Response.json({ prompt_id: 'img' });
    if (pathname === '/history/img') return Response.json({ img: {
      status: { completed: true }, outputs: { 1: { images: [{ filename: 'out.png', type: 'output' }] } },
    } });
    return new Response('png');
  });
  const ctx = context(entries([{ ...account, baseUrl: 'https://comfy.example' }]));
  const result = await createPlugin().execute(ctx, { model: qwen.id, prompt: '修图', image: 'portrait.png' });
  assert.equal(result.status, 200);
  assert.equal(result.body.images[0], 'data:image/png;base64,cG5n');
  assert.deepEqual(paths, ['/system_stats', '/free', '/prompt', '/history/img', '/view']);
});

test('清显存失败不提交，提交失联和远端任务异常均禁止换号重放', async t => {
  let failFree = true;
  let loseSubmitResponse = true;
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/system_stats')) return new Response(null);
    if (url.endsWith('/free')) return new Response(null, { status: failFree ? 503 : 200 });
    if (url.endsWith('/prompt')) {
      if (loseSubmitResponse) throw new Error('sensitive service URL');
      return Response.json({ prompt_id: 'wan-id' });
    }
    return Response.json({ 'wan-id': { status: { status_str: 'error',
      messages: [['execution_error', { exception_message: 'sensitive remote stack' }]] } } });
  });
  const ctx = context(entries([{ ...account, baseUrl: 'https://comfy.example' }]));
  const plugin = createPlugin();
  const req = { model: wan.id, image: 'portrait.png', prompt: '空镜' };
  assert.equal((await plugin.execute(ctx, req)).status, 503);
  assert.equal(fetch.mock.callCount(), 2);
  failFree = false;
  const ambiguous = await plugin.execute(ctx, req);
  assert.equal(ambiguous.retryable, false);
  assert.doesNotMatch(JSON.stringify(ambiguous), /sensitive/);
  loseSubmitResponse = false;
  const accepted = await plugin.execute(ctx, req);
  assert.equal(accepted.remote, 'direct:wan-id');
  const response = await plugin.execute(ctx, { model: wan.id, task: true, remote: accepted.remote });
  assert.equal(response.state, 'failed');
  assert.equal(response.retryable, false);
  assert.doesNotMatch(JSON.stringify(response), /sensitive/);
});

test('解析 VHS_VideoCombine 的 gifs MP4 输出', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname } = new URL(url);
    if (pathname === '/history/vhs-1') return Response.json({
      'vhs-1': {
        status: { completed: true, status_str: 'success' },
        outputs: { 216: { gifs: [{ filename: 'lipsync.mp4', subfolder: 'our', type: 'output' }] } },
      },
    });
    assert.equal(pathname, '/view');
    assert.equal(new URL(url).searchParams.get('filename'), 'lipsync.mp4');
    return new Response('vhs');
  });
  const output = await readComfy({ url: 'https://comfy.example' }, h3, 'vhs-1', AbortSignal.timeout(2000));
  assert.equal(output.state, 'succeeded');
  assert.equal(output.body.videos[0], 'data:video/mp4;base64,dmhz');
});
