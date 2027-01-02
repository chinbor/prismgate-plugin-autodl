import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  API, AutoDLError, allProInstances, getWalletBalance, createProInstance, powerOnProInstance,
  powerOffProInstance, snapshot, createDeployment, deploymentContainers, stopDeployment,
} from './autodl-api.mjs';
import { normalizeUrl, normalizeHfMirror, inputs, httpInference, withSshTunnel } from './inference.mjs';
import { prepareInputs } from './comfy-workflows.mjs';
import { comfyMedia, probeComfy, submitComfy, readComfy, waitComfy } from './comfyui.mjs';

const accounts = new Map();
const keyFor = account => createHash('sha256').update(account.apiKey.trim()).digest('hex');
const wait = (signal, ms = 2500) => delay(ms, undefined, { signal });
const invalid = message => new AutoDLError('CONFIG', message, 400);

const bindingOf = config => (typeof config?.instanceUuid === 'string' ? config.instanceUuid.trim() : '');
const boundMissing = binding => new AutoDLError('BOUND_INSTANCE_NOT_FOUND',
  '绑定的 Pro 实例（' + binding + '）已不存在或已释放，请编辑账号清空或更换实例 ID', 409);

export function matches(row, recipe, config = {}) {
  const binding = bindingOf(config);
  if (binding && row.uuid !== binding) return false;
  if (binding) return Number.isFinite(row.gpuNum) && row.gpuNum >= 1;
  if (row.ramGb && row.ramGb < recipe.minRamGb) return false;
  if (!Number.isFinite(row.gpuNum) || row.gpuNum < 1 || (row.vramGb && row.vramGb < recipe.minVramGb)) return false;
  const gpu = row.gpuName.toUpperCase().replace(/NVIDIA|GEFORCE|RTX|TESLA|[\s_-]/g, '');
  return recipe.preferredGpus.some(name => gpu.startsWith(name.replace(/RTX |\s/g, '')));
}

function validate(config) {
  const idle = config.idleAutoStopSec ?? 300;
  if (!Number.isInteger(idle) || idle < 0 || idle > 86400) throw invalid('空闲关机时间必须为 0 至 86400 秒的整数。');
  const minimum = config.minBalance ?? 1;
  if (!Number.isFinite(minimum) || minimum < 0) throw invalid('余额水位必须是非负金额。');
  if (config.transport && !['ssh', 'http'].includes(config.transport)) throw invalid('推理协议应为 ssh 或 http。');
  const mode = config.executionMode ?? 'auto';
  if (!['reuse-only', 'auto', 'http-direct'].includes(mode)) throw invalid('执行模式无效。');
  return { idle, minimum, mode };
}

function createParams(config, recipe) {
  const image = config.imageUuid || recipe.defaultImageUuid;
  const gpuSpecUuid = (typeof config.gpuSpecUuid === 'string' && config.gpuSpecUuid.trim()) || '5090-p';
  if (bindingOf(config) || config.autoCreate === false)
    throw new AutoDLError('NO_INSTANCE', '没有匹配的 Pro 实例。请准备实例，或在插件设置中启用自动新建并填写镜像和 GPU 规格。', 409);
  if (!image) throw invalid('创建前请填写 imageUuid。');
  const amount = config.reqGpuAmount ?? 1;
  if (!Number.isInteger(amount) || amount < 1 || amount > 4) throw invalid('GPU 数量应为 1 至 4。');
  return {
    image_uuid: image, gpu_spec_uuid: gpuSpecUuid, req_gpu_amount: amount,
    data_center_list: config.dataCenterList, cuda_v_from: config.cudaVFrom ?? 118,
    expand_system_disk_by_gb: config.expandSystemDiskByGb ?? 0,
    instance_name: config.instanceName || 'pg-' + recipe.id + '-' + randomUUID().slice(0, 12),
    start_command: config.startCommand,
  };
}

async function checkWallet(token, minimum, signal) {
  const { assets } = await getWalletBalance(token, signal);
  if (assets < minimum)
    throw new AutoDLError('LOW_BALANCE', '余额 ¥' + assets + ' 低于安全水位 ¥' + minimum.toFixed(2) + '，请充值后重试。', 402);
}

// 所有租约操作（包括定时关机）进入同一队列。失败不能使后续任务永久阻塞。
function enqueue(state, task) {
  const run = state.tail.then(task);
  state.tail = run.catch(() => {});
  const tail = state.tail;
  tail.then(() => {
    if (state.tail === tail && !state.lease && !state.pending) accounts.delete(state.key);
  });
  return run;
}

function persist(state) {
  const { lease, store, key } = state;
  store?.save?.('lease-' + key, lease ? {
    uuid: lease.uuid, enterprise: lease.enterprise, startedAt: lease.startedAt,
  } : null);
}

function guard(state) {
  const lease = state.lease;
  if (!lease.child) {
    const child = fork(new URL('./guardian.mjs', import.meta.url), [], {
      env: { ELECTRON_RUN_AS_NODE: '1' }, execArgv: [], windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.unref();
    child.channel?.unref();
    child.on('error', () => {});
    child.on('exit', () => {
      if (state.lease !== lease) return;
      state.abort.abort();
      enqueue(state, () => {
        clearPending(state);
        return release(state);
      }).catch(() => console.warn('AutoDL 断线保护退出，请检查控制台。'));
    });
    lease.child = child;
  }
  return new Promise((resolve, reject) => {
    const child = lease.child;
    const fail = () => {
      clearTimeout(timer);
      child.off('message', ready);
      reject(new AutoDLError('GUARD', '无法启动断线保护，正在停止实例。'));
    };
    const ready = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(fail, 5000);
    child.once('message', ready);
    child.send({ token: state.token, uuid: lease.uuid, enterprise: lease.enterprise, startedAt: lease.startedAt },
      error => { if (error) fail(); });
  });
}

async function own(state, uuid, enterprise = false) {
  state.lease = { uuid, enterprise };
  persist(state);
  await guard(state);
}

function schedule(state, seconds) {
  const lease = state.lease;
  clearTimeout(lease.timer);
  const timer = setTimeout(() => {
    enqueue(state, async () => {
      if (state.lease === lease && lease.timer === timer) await release(state);
    }).catch(() => console.warn('AutoDL 自动关机失败，已安排重试，请核对控制台。'));
  }, seconds * 1000);
  lease.timer = timer;
  timer.unref();
}

function forget(state) {
  clearTimeout(state.lease?.timer);
  const child = state.lease?.child;
  state.lease = null;
  if (child?.connected) child.send(null, () => {});
  persist(state);
}

function changedBoot(lease, row) {
  return row?.status === 'shutdown' || (lease.startedAt && row?.startedAt && lease.startedAt !== row.startedAt);
}

async function release(state) {
  const { lease, token } = state;
  if (!lease) return;
  clearTimeout(lease.timer);
  try {
    if (lease.enterprise) await stopDeployment(token, lease.uuid);
    else {
      if (lease.startedAt) {
        const row = (await allProInstances(token)).find(item => item.uuid === lease.uuid);
        if (!row) throw Error('无法确认租约');
        if (changedBoot(lease, row)) return forget(state);
        if (!row.startedAt) throw Error('无法确认启动时间');
      }
      await powerOffProInstance(token, lease.uuid);
    }
  } catch {
    schedule(state, 30);
    throw new AutoDLError('STOP_FAILED', 'AutoDL 关机未确认，可能仍在计费。请立即在控制台检查，插件将在 30 秒后重试。');
  }
  forget(state);
}

async function recover(state, signal) {
  if (state.recovered) return;
  const saved = state.store?.read?.('lease-' + state.key);
  if (saved?.uuid) {
    // 只有平台启动时间一致才认领重启前的 Pro 实例，避免误关用户手动重开的机器。
    if (saved.enterprise) state.lease = saved;
    else {
      const row = (await allProInstances(state.token, signal)).find(r => r.uuid === saved.uuid);
      if (!row || changedBoot(saved, row)) persist(state);
      else if (saved.startedAt && row.startedAt === saved.startedAt) state.lease = saved;
      else throw new AutoDLError('CHECK_LEASE', '上次租约缺少可验证的开机时间，请在控制台检查并关闭遗留实例。', 409);
    }
  }
  state.recovered = true;
  if (state.lease) await release(state);
}

async function ready(state, signal) {
  const { token, lease } = state;
  while (true) {
    const row = lease.enterprise
      ? (await deploymentContainers(token, lease.uuid, signal)).find(r => r.status === 'running')
      : (await allProInstances(token, signal)).find(r => r.uuid === lease.uuid);
    if (row?.status === 'running') {
      if (row.startedAt && row.startedAt !== lease.startedAt) {
        lease.startedAt = row.startedAt;
        persist(state);
        await guard(state);
      }
      return row;
    }
    if (['failed', 'error', 'released', 'stopped'].includes(row?.status))
      throw new AutoDLError('BOOT_FAILED', 'AutoDL 实例启动失败。');
    await wait(signal);
  }
}

function resolveInstanceBinding(rows, config) {
  const binding = bindingOf(config);
  if (!binding) return { ...config, instanceUuid: '' };
  if (rows.some(row => row.uuid === binding)) return { ...config, instanceUuid: binding };
  if (binding.length !== 8) throw boundMissing(binding);
  const candidates = rows.filter(row => row.uuid.startsWith(binding));
  if (candidates.length > 1) throw invalid('实例短 UUID 匹配到多台机器，请填写完整 UUID。');
  if (candidates.length === 1) return { ...config, instanceUuid: candidates[0].uuid };
  throw boundMissing(binding);
}

async function acquire(state, recipe, config, minimum, signal) {
  const { token } = state;
  if (config.executionMode === 'reuse-only') {
    const rows = await allProInstances(token, signal);
    const binding = resolveInstanceBinding(rows, config);
    const hot = rows.find(row => row.status === 'running' && matches(row, recipe, binding));
    if (!hot) throw new AutoDLError('NO_RUNNING_INSTANCE',
      '当前为「仅复用开机实例」模式，未发现运行中的匹配 GPU 实例（未触发开机计费）', 409);
    if (state.lease && (state.lease.enterprise || state.lease.uuid !== hot.uuid ||
        changedBoot(state.lease, hot))) await release(state);
    return hot;
  }
  if (config.deployment?.enabled === true) {
    if (state.lease && (!state.lease.enterprise || state.lease.recipe !== recipe.id)) await release(state);
    if (!state.lease) {
      await checkWallet(token, minimum, signal);
      signal.throwIfAborted();
      await own(state, await createDeployment(token, config.deployment), true);
      state.lease.recipe = recipe.id;
    }
    return ready(state, signal);
  }
  if (state.lease?.enterprise) await release(state);
  const rows = await allProInstances(token, signal);
  config = resolveInstanceBinding(rows, config);
  if (state.lease) {
    const previous = rows.find(r => r.uuid === state.lease.uuid);
    if (previous && changedBoot(state.lease, previous)) forget(state);
    else if (previous?.status === 'running' && matches(previous, recipe, config)) return previous;
    else await release(state);
  }
  const bound = Boolean(bindingOf(config));
  const candidates = rows.filter(r => matches(r, recipe, config));
  if (bound && !candidates.length) throw boundMissing(bindingOf(config));
  const hot = candidates.find(r => r.status === 'running');
  if (hot) return hot;
  const cold = candidates.find(r => r.status === 'shutdown');
  // 写操作有独立 15s 截止时间。取消任务也要等到取得资源 ID 后再执行回滚。
  if (cold) {
    await checkWallet(token, minimum, signal);
    signal.throwIfAborted();
    await powerOnProInstance(token, cold.uuid);
    await own(state, cold.uuid);
  } else {
    if (candidates.length) throw new AutoDLError('BUSY', '匹配实例正在切换状态，已阻止重复创建。', 409);
    if (bound) throw boundMissing(bindingOf(config));
    const params = createParams(config, recipe);
    await checkWallet(token, minimum, signal);
    signal.throwIfAborted();
    try {
      await own(state, await createProInstance(token, params));
    } catch (err) {
      if (!state.lease && !config.instanceName && ['AUTODL_NETWORK', 'AUTODL_MISSING_ID'].includes(err.code)) {
        const found = (await allProInstances(token)).filter(r => r.name === params.instance_name);
        if (found.length === 1) await own(state, found[0].uuid);
      }
      throw err;
    }
  }
  return ready(state, signal);
}

async function managedEndpoint(state, row, config, signal) {
  const needsSnapshot = config.transport === 'http' ? !row.customServiceUrl && !row.serviceDomain
    : config.transport === 'ssh' ? !row.sshHost : !row.sshHost && !row.customServiceUrl;
  if (needsSnapshot && !state.lease?.enterprise) row = await snapshot(state.token, row, signal);
  const useHttp = config.transport === 'http' || (config.transport !== 'ssh' && row.customServiceUrl);
  if (!useHttp) return { row };
  const url = row.customServiceUrl || (row.serviceDomain && 'https://' + row.serviceDomain);
  if (!url) throw invalid('实例未提供 HTTP 推理地址。');
  if (config.inferenceKey?.trim() === state.token) throw invalid('推理密钥不能与开发者 Token 相同。');
  return { url, key: config.inferenceKey };
}

function connect(endpoint, state, config, signal, action) {
  return endpoint.row
    ? withSshTunnel(endpoint.row, config, signal, state.token, action)
    : action(endpoint, signal);
}

async function probe(remote, signal) {
  for (let retry = 0; ; retry++) {
    try { return await probeComfy(remote, signal); }
    catch (err) {
      if (err.code !== 'AUTODL_COMFY_NETWORK' || retry >= 3) throw err;
      await wait(signal);
    }
  }
}

const processing = remote => ({ status: 202, remote, state: 'processing', body: { status: 'processing' } });

async function idleLease(state, idle) {
  if (!state.lease) return;
  if (idle === 0) await release(state);
  else schedule(state, idle);
}

function clearPending(state) {
  clearTimeout(state.pending?.timer);
  state.pending = null;
}

function keepPending(state, job, seconds) {
  state.pending = job;
  job.timer = setTimeout(() => {
    enqueue(state, async () => {
      if (state.pending !== job) return;
      clearPending(state);
      // 有期限的租约避免调用方不再轮询时让插件启动的实例一直计费。
      await idleLease(state, job.idle);
    }).catch(() => console.warn('AutoDL 异步任务超时后关机失败，请核对控制台。'));
  }, seconds * 1000);
  job.timer.unref();
}

async function poll(state, account, recipe, remote, signal) {
  const job = state.pending;
  if (!job || job.remote !== remote || job.recipe !== recipe.id || job.accountId !== account.id)
    throw new AutoDLError('TASK_UNKNOWN', '未找到该账号的在途任务，禁止重新提交。', 404);
  let output;
  try {
    output = await connect(job.endpoint, state, job.config, signal,
      (endpoint, active) => readComfy(endpoint, recipe, job.id, active));
  } catch (err) {
    if (signal.aborted || ['AUTODL_COMFY_NETWORK', 'AUTODL_SSH_CONNECT'].includes(err.code) ||
        (err.code === 'AUTODL_COMFY_HTTP' && err.status === 503)) return processing(remote);
    clearPending(state);
    await idleLease(state, job.idle);
    throw err;
  }
  if (!output) return processing(remote);
  clearPending(state);
  try { await idleLease(state, job.idle); }
  catch { console.warn('AutoDL 已生成结果，关机未确认，请核对控制台。'); }
  return output;
}

export function run(account, recipe, body, config = {}, ctx = {}, req = {}) {
  const key = keyFor(account);
  const current = accounts.get(key);
  if (req.task) {
    if (!current || typeof req.remote !== 'string')
      throw new AutoDLError('TASK_UNKNOWN', '未找到该账号的在途任务，禁止重新提交。', 404);
    const signal = AbortSignal.any([AbortSignal.timeout(45000), current.abort.signal, ...(ctx.signal ? [ctx.signal] : [])]);
    return enqueue(current, () => poll(current, account, recipe, req.remote, signal));
  }

  const payload = prepareInputs(recipe, body);
  const base = normalizeUrl(account.baseUrl);
  const { idle, minimum, mode } = validate(config);
  if (mode === 'http-direct' && base === API) throw invalid('仅直连 HTTP 模式需要在 API 账号中填写独立推理服务地址。');
  if (mode === 'reuse-only' && base !== API) throw invalid('仅复用开机实例模式需要使用默认 AutoDL API 地址。');
  if (base === API && config.transport !== 'http') normalizeHfMirror(config.hfMirror);
  const media = recipe.async || (base === API && config.transport === 'ssh') ? comfyMedia(payload) : undefined;
  const quantization = config.quantization ?? 'INT8';
  if (recipe.quantization && !recipe.quantization.includes(quantization))
    throw invalid('MiniMax H3 仅支持 INT8、GGUF 或 FP8。');

  const state = current || { key, token: account.apiKey.trim(), store: ctx.store, tail: Promise.resolve(), abort: new AbortController() };
  accounts.set(key, state);
  const deadline = AbortSignal.timeout(Math.min(recipe.timeoutSeconds, 155) * 1000);
  const signal = AbortSignal.any([deadline, state.abort.signal, ...(ctx.signal ? [ctx.signal] : [])]);
  return enqueue(state, async () => {
    signal.throwIfAborted();
    if (state.pending) {
      const job = state.pending;
      if (req.runId && job.runId === req.runId && job.recipe === recipe.id && job.accountId === account.id)
        return processing(job.remote);
      throw new AutoDLError('BUSY', '该账号已有待完成的 ComfyUI 任务，请先轮询结果。', 409);
    }
    if (state.lease) {
      clearTimeout(state.lease.timer);
      state.lease.timer = null;
    }

    let submitted = false;
    try {
      let endpoint;
      let instanceUuid = 'direct';
      if (base === API) {
        await recover(state, signal);
        const row = await acquire(state, recipe, config, minimum, signal);
        instanceUuid = row.uuid;
        if (typeof instanceUuid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(instanceUuid))
          throw invalid('实例 UUID 无效。');
        endpoint = await managedEndpoint(state, row, config, signal);
      } else {
        if (state.lease) await release(state);
        endpoint = { url: base.replace(/\/v1$/i, ''), key: account.apiKey };
      }
      const output = await connect(endpoint, state, config, signal, async (remote, active) => {
        const comfy = await probe(remote, active);
        if (!comfy && !recipe.async && !endpoint.row)
          return httpInference(remote.url, remote.key, recipe, inputs(recipe, body), active);
        if (!comfy) throw new AutoDLError('COMFY_ENDPOINT', '推理地址未提供 ComfyUI API。', 502);
        const id = await submitComfy(remote, recipe, payload, quantization, active, media);
        submitted = true;
        if (!recipe.async) return waitComfy(remote, recipe, id, active);
        // 保存实例与连接方式，轮询只访问原实例，不进入调度或余额检查。
        const remoteId = instanceUuid + ':' + id;
        keepPending(state, { remote: remoteId, id, endpoint, config, idle,
          recipe: recipe.id, accountId: account.id, runId: req.runId }, recipe.timeoutSeconds);
        return processing(remoteId);
      });
      if (!state.pending) await idleLease(state, idle);
      return output;
    } catch (err) {
      const preventReplay = submitted || err.retryable === false;
      let error = err;
      try {
        if (state.lease && err.code !== 'AUTODL_STOP_FAILED') await release(state);
      } catch (stopError) { error = stopError; }
      if (error.code !== 'AUTODL_STOP_FAILED') {
        if (deadline.aborted) error = new AutoDLError('TIMEOUT', 'AutoDL 请求超过单次执行时限。', 504);
        else if (signal.aborted) error = new AutoDLError('CANCELLED', 'AutoDL 请求已取消。', 499);
      }
      if (preventReplay) error.retryable = false;
      throw error;
    }
  });
}


export async function shutdown(account) {
  const states = account ? [accounts.get(keyFor(account))].filter(Boolean) : [...accounts.values()];
  await Promise.all(states.map(state => {
    state.abort.abort();
    return enqueue(state, () => {
      clearPending(state);
      return release(state);
    });
  }));
}

function drain() {
  if (accounts.size) shutdown().catch(() => console.warn('请立即检查 AutoDL 控制台，未确认全部关机。'));
}

process.once('beforeExit', drain);
for (const name of ['SIGINT', 'SIGTERM']) {
  const handle = () => {
    const standalone = process.listenerCount(name) === 1;
    process.off(name, handle);
    shutdown().catch(() => console.warn('AutoDL 退出清理失败，请立即核对控制台。')).finally(() => {
      if (standalone) process.exitCode = name === 'SIGINT' ? 130 : 143;
    });
  };
  process.on(name, handle);
}
