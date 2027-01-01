import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  API, AutoDLError, allProInstances, getWalletBalance, createProInstance, powerOnProInstance,
  powerOffProInstance, snapshot, createDeployment, deploymentContainers, stopDeployment,
} from './autodl-api.mjs';
import { normalizeUrl, normalizeHfMirror, inputs, httpInference, sshInference } from './inference.mjs';

const accounts = new Map();
const keyFor = account => createHash('sha256').update(account.apiKey.trim()).digest('hex');
const wait = (signal, ms = 2500) => delay(ms, undefined, { signal });
const invalid = message => new AutoDLError('CONFIG', message, 400);

export function matches(row, recipe, config = {}) {
  if (config.instanceUuid && row.uuid !== config.instanceUuid) return false;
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
  if (config.instanceUuid || config.autoCreate === false || !(config.autoCreate === true || (image && config.gpuSpecUuid)))
    throw new AutoDLError('NO_INSTANCE', '没有匹配的 Pro 实例。请准备实例，或在插件设置中启用自动新建并填写镜像和 GPU 规格。', 409);
  if (!image || !config.gpuSpecUuid) throw invalid('创建前请填写 imageUuid 和 gpuSpecUuid。');
  const amount = config.reqGpuAmount ?? 1;
  if (!Number.isInteger(amount) || amount < 1 || amount > 4) throw invalid('GPU 数量应为 1 至 4。');
  return {
    image_uuid: image, gpu_spec_uuid: config.gpuSpecUuid, req_gpu_amount: amount,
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
    if (state.tail === tail && !state.lease) accounts.delete(state.key);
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
      enqueue(state, () => release(state)).catch(() => console.warn('AutoDL 断线保护退出，请检查控制台。'));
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
  const binding = config.instanceUuid;
  if (typeof binding !== 'string' || binding.length !== 8 || rows.some(row => row.uuid === binding)) return config;
  const candidates = rows.filter(row => row.uuid.startsWith(binding));
  if (candidates.length > 1) throw invalid('实例短 UUID 匹配到多台机器，请填写完整 UUID。');
  return candidates.length === 1 ? { ...config, instanceUuid: candidates[0].uuid } : config;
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
  const candidates = rows.filter(r => matches(r, recipe, config));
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

async function infer(state, row, recipe, payload, config, signal) {
  const needsSnapshot = config.transport === 'http' ? !row.customServiceUrl && !row.serviceDomain
    : config.transport === 'ssh' ? !row.sshHost : !row.sshHost && !row.customServiceUrl;
  if (needsSnapshot && !state.lease?.enterprise)
    row = await snapshot(state.token, row, signal);
  const useHttp = config.transport === 'http' || (config.transport !== 'ssh' && row.customServiceUrl);
  if (useHttp) {
    const url = row.customServiceUrl || (row.serviceDomain && 'https://' + row.serviceDomain);
    if (!url) throw invalid('实例未提供 HTTP 推理地址。');
    if (config.inferenceKey && config.inferenceKey === state.token) throw invalid('推理密钥不能与开发者 Token 相同。');
    return httpInference(url, config.inferenceKey, recipe, payload, signal);
  }
  for (let i = 0; ; i++) {
    try { return await sshInference(row, recipe, payload, config, signal, state.token); }
    catch (err) {
      if (err.code !== 'AUTODL_SSH_CONNECT' || !state.lease || i >= 3) throw err;
      await wait(signal);
    }
  }
}

export function run(account, recipe, body, config = {}, ctx = {}) {
  const payload = inputs(recipe, body);
  const base = normalizeUrl(account.baseUrl);
  const { idle, minimum, mode } = validate(config);
  if (mode === 'http-direct' && base === API) throw invalid('仅直连 HTTP 模式需要在 API 账号中填写独立推理服务地址。');
  if (mode === 'reuse-only' && base !== API) throw invalid('仅复用开机实例模式需要使用默认 AutoDL API 地址。');
  if (base === API && config.transport !== 'http') normalizeHfMirror(config.hfMirror);
  if (recipe.quantization && config.quantization && !recipe.quantization.includes(config.quantization))
    throw invalid('H3 仅支持 INT8 或 GGUF。');
  const key = keyFor(account);
  let state = accounts.get(key);
  if (!state) {
    state = { key, token: account.apiKey.trim(), store: ctx.store, tail: Promise.resolve(), abort: new AbortController() };
    accounts.set(key, state);
  }
  const deadline = AbortSignal.timeout(recipe.timeoutSeconds * 1000);
  const signal = AbortSignal.any([deadline, state.abort.signal, ...(ctx.signal ? [ctx.signal] : [])]);
  return enqueue(state, async () => {
    signal.throwIfAborted();
    if (state.lease) {
      clearTimeout(state.lease.timer);
      state.lease.timer = null;
    }
    try {
      if (base !== API) {
        if (state.lease) await release(state);
        return await httpInference(base, account.apiKey, recipe, payload, signal);
      }
      await recover(state, signal);
      const row = await acquire(state, recipe, config, minimum, signal);
      signal.throwIfAborted();
      const output = await infer(state, row, recipe, payload, config, signal);
      signal.throwIfAborted();
      if (state.lease) {
        if (idle === 0) await release(state);
        else schedule(state, idle);
      }
      return output;
    } catch (err) {
      if (state.lease && err.code !== 'AUTODL_STOP_FAILED') await release(state);
      throw err;
    }
  }).catch(err => {
    if (err.code === 'AUTODL_STOP_FAILED') throw err;
    if (deadline.aborted) throw new AutoDLError('TIMEOUT', 'AutoDL 任务超过配方时限。', 504);
    if (signal.aborted) throw new AutoDLError('CANCELLED', 'AutoDL 任务已取消。', 499);
    throw err;
  });
}

export async function shutdown(account) {
  const states = account ? [accounts.get(keyFor(account))].filter(Boolean) : [...accounts.values()];
  await Promise.all(states.map(state => {
    state.abort.abort();
    return enqueue(state, () => release(state));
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
