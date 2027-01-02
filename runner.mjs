import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AutoDLError, allProInstances, getWalletBalance, createProInstance, powerOnProInstance,
  powerOffProInstance, snapshot, instanceStatus, listPrivateImages, findInstanceByIdOrShort,
} from './autodl-api.mjs';
import { withSshTunnel } from './inference.mjs';
import { prepareInputs } from './comfy-workflows.mjs';
import { comfyMedia, probeComfy, readObjectInfo, submitComfy, readComfy, waitComfy } from './comfyui.mjs';
import {
  requireTemplate, templateForAccount, resolveImagePlan, matchesTemplateInstance,
  rankTemplateInstance, evaluateObjectInfo,
} from './templates.mjs';
import { runSshProvision } from './provision.mjs';

const accounts = new Map();
const keyFor = account => createHash('sha256').update(account.apiKey.trim()).digest('hex');
const wait = (signal, ms = 2500) => delay(ms, undefined, { signal });
const invalid = message => new AutoDLError('CONFIG', message, 400);
const MAX_KEEP_ALIVE_MS = 15 * 60_000;

export const bindKey = accountId => 'instance-' + accountId;
export const discoveryKey = accountId => 'discovery-' + accountId;

/** 离线测试可替换连接层、初始化脚本执行器与重置内存状态，生产路径始终走 SSH。 */
export const runtime = {
  connect: null,
  provision: null,
  probeDelayMs: 2500,
  reset() {
    for (const state of accounts.values()) {
      clearTimeout(state.lease?.timer);
      clearTimeout(state.pending?.timer);
    }
    accounts.clear();
  },
};

export function keepAliveMsFor(recipe) {
  const baseSec = Number.isFinite(recipe?.timeoutSeconds) ? recipe.timeoutSeconds + 120 : 720;
  return Math.min(Math.max(baseSec, 300) * 1000, MAX_KEEP_ALIVE_MS);
}

export function configFor(ctx = {}) {
  const standard = ctx.config?.get?.() ?? {};
  const idle = standard.idleAutoStopSec ?? 300;
  const minimum = standard.minBalance ?? 1;
  if (!Number.isInteger(idle) || idle < 0 || idle > 86400) throw invalid('空闲关机时间必须为 0 至 86400 秒的整数。');
  if (!Number.isFinite(minimum) || minimum < 0) throw invalid('余额水位必须是非负金额。');
  return { idleAutoStopSec: idle, minBalance: minimum };
}

async function checkWallet(token, minimum, signal) {
  const { assets } = await getWalletBalance(token, signal);
  if (assets < minimum)
    throw new AutoDLError('LOW_BALANCE', '余额 ¥' + assets + ' 低于安全水位 ¥' + minimum.toFixed(2) + '，请充值后重试。', 402);
}

function enqueue(state, task) {
  const runTask = state.tail.then(task);
  state.tail = runTask.catch(() => {});
  const tail = state.tail;
  tail.then(() => {
    if (state.tail === tail && !state.lease && !state.pending) accounts.delete(state.key);
  });
  return runTask;
}

function persist(state) {
  const { lease, store, key } = state;
  store?.save?.('lease-' + key, lease ? { uuid: lease.uuid, startedAt: lease.startedAt } : null);
}

function persistJob(state) {
  const job = state.pending;
  state.store?.save?.('job-' + state.accountId, job ? {
    remote: job.remote,
    id: job.id,
    recipe: job.recipe,
    accountId: job.accountId,
    instanceUuid: job.instanceUuid,
    idle: job.idle,
    ...(job.runId ? { runId: job.runId } : {}),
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
      child.off('message', readyHandler);
      reject(new AutoDLError('GUARD', '无法启动断线保护，正在停止实例。'));
    };
    const readyHandler = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(fail, 5000);
    child.once('message', readyHandler);
    child.send({ token: state.token, uuid: lease.uuid, startedAt: lease.startedAt },
      error => { if (error) fail(); });
  });
}

async function own(state, uuid, startedAt) {
  state.lease = startedAt ? { uuid, startedAt } : { uuid };
  persist(state);
  if (typeof runtime.connect !== 'function') await guard(state);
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
    if (lease.startedAt) {
      const row = (await allProInstances(token)).find(item => item.uuid === lease.uuid);
      if (!row) throw Error('无法确认租约');
      if (changedBoot(lease, row)) return forget(state);
      if (!row.startedAt) throw Error('无法确认启动时间');
    }
    await powerOffProInstance(token, lease.uuid);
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
    const row = (await allProInstances(state.token, signal)).find(r => r.uuid === saved.uuid);
    if (!row || changedBoot(saved, row)) persist(state);
    else if (saved.startedAt && row.startedAt === saved.startedAt) state.lease = saved;
    else throw new AutoDLError('CHECK_LEASE', '上次租约缺少可验证的开机时间，请在控制台检查并关闭遗留实例。', 409);
  }
  const job = state.store?.read?.('job-' + state.accountId);
  if (job?.remote && !state.pending) state.pending = job;
  state.recovered = true;
  if (state.lease && !state.pending) await release(state);
}

async function ready(state, signal) {
  const { token, lease } = state;
  while (true) {
    const row = (await allProInstances(token, signal)).find(r => r.uuid === lease.uuid);
    if (row?.status === 'running') {
      if (row.startedAt && row.startedAt !== lease.startedAt) {
        lease.startedAt = row.startedAt;
        persist(state);
        if (typeof runtime.connect !== 'function') await guard(state);
      }
      return row;
    }
    if (['failed', 'error', 'released', 'stopped'].includes(row?.status))
      throw new AutoDLError('BOOT_FAILED', 'AutoDL 实例启动失败。');
    await wait(signal, runtime.probeDelayMs);
  }
}

/**
 * 登录阶段只读校验（严格 0 费用：绝不建机、绝不开机、绝不关机）。
 * - 校验所选模板有效；
 * - 校验 Token 可正常查余额与实例列表；
 * - 显式填写了 meta.instanceUuid 时确认该实例存在并绑定；
 * - 留空时若名下已有匹配该模板的实例则记录复用线索，否则标记为 pending-lazy 待首次生成时按模板初始化。
 */
export async function inspectAccountBinding(account, ctx = {}, signal) {
  const template = requireTemplate(account?.meta?.templateId);
  const token = account?.apiKey?.trim();
  const [wallet, rows] = await Promise.all([
    getWalletBalance(token, signal),
    allProInstances(token, signal),
  ]);
  const explicitId = typeof account?.meta?.instanceUuid === 'string' ? account.meta.instanceUuid.trim() : '';
  const prevBinding = ctx.store?.read?.(bindKey(account.id));
  const prevDiscovery = ctx.store?.read?.(discoveryKey(account.id));
  if (prevDiscovery && prevDiscovery.templateId !== template.id) {
    ctx.store?.save?.(discoveryKey(account.id), null);
  }

  if (explicitId) {
    const matched = findInstanceByIdOrShort(rows, explicitId);
    if (!matched) {
      throw new AutoDLError(
        'BOUND_INSTANCE_NOT_FOUND',
        '绑定实例 "' + explicitId + '" 不存在于当前账号，请核对实例 ID 或留空改由模板自动准备。',
        404,
      );
    }
    const record = {
      uuid: matched.uuid,
      templateId: template.id,
      explicit: true,
      gpuSpecUuid: matched.gpuSpecUuid || template.machine.gpuSpecUuid,
      applicationUuid: matched.applicationUuid || '',
      privateImageUuid: matched.imageUuid || '',
      mode: 'explicit-bound',
      provisionedScriptId: prevBinding?.uuid === matched.uuid ? prevBinding.provisionedScriptId || '' : '',
    };
    ctx.store?.save?.(bindKey(account.id), record);
    return { wallet, binding: record, status: matched.status };
  }

  const candidates = rows.filter(row => matchesTemplateInstance(row, template));
  if (candidates.length) {
    const boundUuid = prevBinding?.templateId === template.id ? prevBinding.uuid : '';
    const best = candidates.sort((a, b) => rankTemplateInstance(b, template, boundUuid) - rankTemplateInstance(a, template, boundUuid))[0];
    const record = {
      uuid: best.uuid,
      templateId: template.id,
      explicit: false,
      gpuSpecUuid: best.gpuSpecUuid || template.machine.gpuSpecUuid,
      applicationUuid: best.applicationUuid || '',
      privateImageUuid: best.imageUuid || '',
      mode: 'existing-reused',
      provisionedScriptId: prevBinding?.uuid === best.uuid ? prevBinding.provisionedScriptId || '' : '',
    };
    ctx.store?.save?.(bindKey(account.id), record);
    return { wallet, binding: record, status: best.status };
  }

  const lazy = {
    uuid: '',
    templateId: template.id,
    explicit: false,
    gpuSpecUuid: template.machine.gpuSpecUuid,
    applicationUuid: '',
    privateImageUuid: '',
    mode: 'pending-lazy',
    provisionedScriptId: '',
  };
  ctx.store?.save?.(bindKey(account.id), lazy);
  return { wallet, binding: lazy, status: 'pending-lazy' };
}

async function createWithPlan(token, template, accountId, plan, signal) {
  const gpuSpecUuid = template.machine.gpuSpecUuid;
  const instanceName = (template.machine.instanceNamePrefix || 'prismgate') + '-' + accountId;

  if (plan.mode === 'owned-app' || plan.mode === 'fallback-app') {
    const uuid = await createProInstance(token, {
      gpu_spec_uuid: gpuSpecUuid,
      application_uuid: plan.applicationUuid,
      application_version: plan.applicationVersion || 'latest',
      instance_name: instanceName,
    }, signal);
    return {
      uuid,
      mode: plan.mode,
      applicationUuid: plan.applicationUuid,
      privateImageUuid: '',
      requiresBootstrap: plan.requiresBootstrap,
    };
  }

  if (plan.mode === 'private-image') {
    try {
      const uuid = await createProInstance(token, {
        gpu_spec_uuid: gpuSpecUuid,
        image_uuid: plan.imageUuid,
        instance_name: instanceName,
      }, signal);
      return {
        uuid,
        mode: 'private-image',
        applicationUuid: '',
        privateImageUuid: plan.imageUuid,
        requiresBootstrap: false,
      };
    } catch (err) {
      if (err instanceof AutoDLError && err.code === 'AUTODL_API_ERROR' && plan.fallback) {
        return createWithPlan(token, template, accountId, plan.fallback, signal);
      }
      throw err;
    }
  }

  throw new AutoDLError('IMAGE_UNSET', '模板镜像方案无效。', 503);
}

async function acquire(state, account, template, ctx, minimum, signal) {
  const token = state.token;
  const explicitId = typeof account?.meta?.instanceUuid === 'string' ? account.meta.instanceUuid.trim() : '';
  const prevBinding = ctx.store?.read?.(bindKey(account.id));
  const rows = await allProInstances(token, signal);

  let row = null;
  let mode = '';
  let requiresBootstrap = false;
  let created = false;

  if (explicitId) {
    row = findInstanceByIdOrShort(rows, explicitId);
    if (!row) {
      throw new AutoDLError(
        'BOUND_INSTANCE_NOT_FOUND',
        '账号绑定的实例 "' + explicitId + '" 已不存在或已释放，请编辑账号更新或清空实例 ID。',
        404,
      );
    }
    mode = 'explicit-bound';
    requiresBootstrap = false;
  } else {
    const candidates = rows.filter(item => matchesTemplateInstance(item, template));
    if (candidates.length) {
      const boundUuid = prevBinding?.templateId === template.id ? prevBinding.uuid : '';
      row = candidates.sort((a, b) => rankTemplateInstance(b, template, boundUuid) - rankTemplateInstance(a, template, boundUuid))[0];
      mode = 'existing-reused';
      requiresBootstrap = false;
    }
  }

  if (!row) {
    const needsPrivateCheck = !template?.image?.applicationUuid?.trim() && Boolean(template?.image?.privateImageUuid?.trim());
    const privateImages = needsPrivateCheck ? await listPrivateImages(token, signal).catch(() => []) : [];
    const plan = resolveImagePlan(template, privateImages);
    await checkWallet(token, minimum, signal);
    signal.throwIfAborted();
    const createdInfo = await createWithPlan(token, template, account.id, plan, signal);
    created = true;
    mode = createdInfo.mode;
    requiresBootstrap = createdInfo.requiresBootstrap;
    const bindingRecord = {
      uuid: createdInfo.uuid,
      templateId: template.id,
      explicit: false,
      gpuSpecUuid: template.machine.gpuSpecUuid,
      applicationUuid: createdInfo.applicationUuid,
      privateImageUuid: createdInfo.privateImageUuid,
      mode,
      provisionedScriptId: '',
    };
    ctx.store?.save?.(bindKey(account.id), bindingRecord);
    if (state.lease && state.lease.uuid !== createdInfo.uuid) await release(state);
    await own(state, createdInfo.uuid);
    row = await ready(state, signal);
    return { row, binding: bindingRecord, requiresBootstrap, created };
  }

  const bindingRecord = {
    uuid: row.uuid,
    templateId: template.id,
    explicit: Boolean(explicitId),
    gpuSpecUuid: row.gpuSpecUuid || template.machine.gpuSpecUuid,
    applicationUuid: row.applicationUuid || '',
    privateImageUuid: row.imageUuid || '',
    mode,
    provisionedScriptId: prevBinding?.uuid === row.uuid ? prevBinding.provisionedScriptId || '' : '',
  };
  ctx.store?.save?.(bindKey(account.id), bindingRecord);

  if (state.lease && (state.lease.uuid !== row.uuid || changedBoot(state.lease, row))) await release(state);
  if (row.status === 'running') {
    if (state.lease && state.lease.uuid === row.uuid && row.startedAt && !state.lease.startedAt) {
      state.lease.startedAt = row.startedAt;
      persist(state);
      if (typeof runtime.connect !== 'function') await guard(state);
    }
    return { row, binding: bindingRecord, requiresBootstrap, created };
  }
  if (row.status !== 'shutdown')
    throw new AutoDLError('BUSY', '匹配实例正在切换状态，已阻止重复开机。', 409);

  await checkWallet(token, minimum, signal);
  signal.throwIfAborted();
  await powerOnProInstance(token, row.uuid, signal);
  await own(state, row.uuid);
  row = await ready(state, signal);
  return { row, binding: bindingRecord, requiresBootstrap, created };
}

async function managedRow(state, row, signal) {
  if (!row.sshHost || !row.sshPassword) row = await snapshot(state.token, row, signal);
  if (state.lease && state.lease.uuid === row.uuid && row.startedAt && !state.lease.startedAt) {
    state.lease.startedAt = row.startedAt;
    persist(state);
    if (typeof runtime.connect !== 'function') await guard(state);
  }
  if (!row.sshHost) throw invalid('实例未提供 SSH 连接信息。');
  return row;
}

function connect(row, state, signal, action) {
  if (typeof runtime.connect === 'function') return runtime.connect(row, signal, action);
  return withSshTunnel(row, signal, state.token, action);
}

function provision(row, template, state, signal) {
  if (typeof runtime.provision === 'function') return runtime.provision(row, template, signal);
  return runSshProvision(row, template, signal, state.token);
}

async function probe(remote, signal, maxRetries = 12) {
  for (let retry = 0; ; retry++) {
    try { return await probeComfy(remote, signal); }
    catch (err) {
      if (err.code !== 'AUTODL_COMFY_NETWORK' || retry >= maxRetries) throw err;
      await wait(signal, runtime.probeDelayMs);
    }
  }
}

async function ensureModelDiscovery(remote, account, instanceUuid, template, recipe, ctx, signal) {
  const cached = ctx.store?.read?.(discoveryKey(account.id));
  const hit = cached &&
    cached.instanceUuid === instanceUuid &&
    cached.templateId === template.id &&
    Array.isArray(cached.verifiedModels) &&
    cached.verifiedModels.includes(recipe.id);
  if (hit) return cached;

  const objectInfo = await readObjectInfo(remote, signal);
  const evaluated = {
    ...evaluateObjectInfo(template, objectInfo),
    instanceUuid,
  };
  ctx.store?.save?.(discoveryKey(account.id), evaluated);
  if (!evaluated.verifiedModels.includes(recipe.id)) {
    const missing = evaluated.missingByModel?.[recipe.id] || [];
    const detail = missing.length ? '缺少必需节点：' + missing.join(', ') : '模板模型能力探测未通过';
    throw new AutoDLError(
      'MISSING_NODES',
      '实例 ' + instanceUuid + ' 当前不满足模型 ' + recipe.id + ' 的运行要求（' + detail + '）。',
      502,
    );
  }
  return evaluated;
}

const processing = remote => ({ status: 202, remote, state: 'processing', body: { status: 'processing' } });
const accepted = (remote, recipe) => ({
  status: 202,
  remote,
  state: 'processing',
  keepAliveMs: keepAliveMsFor(recipe),
  body: { status: 'processing' },
});

async function idleLease(state, idle) {
  if (!state.lease) return;
  if (idle === 0) await release(state);
  else schedule(state, idle);
}

function clearPending(state) {
  clearTimeout(state.pending?.timer);
  state.pending = null;
  persistJob(state);
}

function keepPending(state, job, seconds) {
  state.pending = job;
  persistJob(state);
  job.timer = setTimeout(() => {
    enqueue(state, async () => {
      if (state.pending !== job) return;
      clearPending(state);
      await idleLease(state, job.idle);
    }).catch(() => console.warn('AutoDL 异步任务超时后关机失败，请核对控制台。'));
  }, seconds * 1000);
  job.timer.unref();
}

function unknownError(code, message, status = 404) {
  const err = new AutoDLError(code, message, status);
  err.state = 'unknown';
  err.retryable = false;
  return err;
}

async function resolvePollRow(state, job, signal) {
  if (job.row) return job.row;
  let live;
  try {
    live = await snapshot(state.token, { uuid: job.instanceUuid }, signal);
  } catch (err) {
    const listed = await allProInstances(state.token, signal).catch(() => null);
    live = listed?.find(item => item.uuid === job.instanceUuid);
    if (!live) throw err;
  }
  if (['shutdown', 'released', 'failed', 'error', 'stopped'].includes(live.status)) {
    throw unknownError(
      'TASK_INSTANCE_STOPPED',
      '原实例已关机或不可达，无法确认任务结果，请在控制台核对输出，禁止自动重提。',
      409,
    );
  }
  if (typeof runtime.connect !== 'function' && !live.sshHost) {
    live = await snapshot(state.token, live, signal);
    if (!live.sshHost) throw new AutoDLError('SSH_CONNECT', '重启后暂未拿到实例 SSH 信息，请稍后重试轮询。');
  }
  job.row = live;
  return live;
}

async function poll(state, account, recipe, remote, signal) {
  const job = state.pending;
  if (!job || job.remote !== remote || job.recipe !== recipe.id || job.accountId !== account.id)
    throw unknownError('TASK_UNKNOWN', '未找到该账号的在途任务，禁止重新提交。', 404);
  let output;
  try {
    const row = await resolvePollRow(state, job, signal);
    output = await connect(row, state, signal, (endpoint, active) => readComfy(endpoint, recipe, job.id, active));
  } catch (err) {
    if (signal.aborted || ['AUTODL_COMFY_NETWORK', 'AUTODL_SSH_CONNECT', 'AUTODL_NETWORK'].includes(err.code) ||
        (err.code === 'AUTODL_COMFY_HTTP' && err.status === 503)) return processing(remote);
    clearPending(state);
    await idleLease(state, job.idle);
    err.retryable = false;
    throw err;
  }
  if (!output) return processing(remote);
  clearPending(state);
  try { await idleLease(state, job.idle); }
  catch { console.warn('AutoDL 已生成结果，关机未确认，请核对控制台。'); }
  return output;
}

function stateFor(account, ctx = {}) {
  const key = keyFor(account);
  const current = accounts.get(key);
  if (current) {
    current.store = ctx.store || current.store;
    current.accountId = account.id;
    return current;
  }
  const state = {
    key, token: account.apiKey.trim(), accountId: account.id, store: ctx.store,
    tail: Promise.resolve(), abort: new AbortController(),
  };
  accounts.set(key, state);
  return state;
}

export function run(account, recipe, body, config = {}, ctx = {}, req = {}) {
  const state = stateFor(account, ctx);
  if (req.task) {
    if (typeof req.remote !== 'string' || !req.remote.trim() || req.remote === '.' || req.remote === '..')
      throw unknownError('TASK_UNKNOWN', '未找到该账号的在途任务，禁止重新提交。', 404);
    const signal = AbortSignal.any([AbortSignal.timeout(45000), state.abort.signal, ...(ctx.signal ? [ctx.signal] : [])]);
    return enqueue(state, async () => {
      await recover(state, signal);
      return poll(state, account, recipe, req.remote, signal);
    });
  }

  const template = templateForAccount(account);
  if (!Array.isArray(template.models) || !template.models.includes(recipe.id)) {
    throw new AutoDLError(
      'MODEL_NOT_IN_TEMPLATE',
      '当前账号所选模板「' + template.label + '」不包含模型 ' + recipe.id + '。',
      400,
    );
  }

  const payload = prepareInputs(recipe, body);
  const { idleAutoStopSec: idle, minBalance: minimum } = config.idleAutoStopSec != null ? config : configFor(ctx);
  const media = comfyMedia(payload);
  const deadline = AbortSignal.timeout(Math.min(recipe.timeoutSeconds, 155) * 1000);
  const signal = AbortSignal.any([deadline, state.abort.signal, ...(ctx.signal ? [ctx.signal] : [])]);
  return enqueue(state, async () => {
    signal.throwIfAborted();
    await recover(state, signal);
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
      const acquired = await acquire(state, account, template, ctx, minimum, signal);
      const row = await managedRow(state, acquired.row, signal);
      const instanceUuid = row.uuid;
      if (typeof instanceUuid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(instanceUuid))
        throw invalid('实例 UUID 无效。');

      const scriptId = template?.provision?.scriptId || '';
      if (acquired.requiresBootstrap && scriptId && acquired.binding.provisionedScriptId !== scriptId) {
        await provision(row, template, state, signal);
        ctx.store?.save?.(bindKey(account.id), { ...acquired.binding, provisionedScriptId: scriptId });
      }

      const output = await connect(row, state, signal, async (remote, active) => {
        const comfy = await probe(remote, active);
        if (!comfy) throw new AutoDLError('COMFY_ENDPOINT', '推理地址未提供 ComfyUI API。', 502);
        await ensureModelDiscovery(remote, account, instanceUuid, template, recipe, ctx, active);
        const id = await submitComfy(remote, recipe, payload, 'INT8', active, media);
        submitted = true;
        if (!recipe.async) return waitComfy(remote, recipe, id, active);
        const remoteId = instanceUuid + ':' + id;
        keepPending(state, {
          remote: remoteId, id, row, idle, recipe: recipe.id, accountId: account.id,
          instanceUuid, runId: req.runId,
        }, recipe.timeoutSeconds);
        return accepted(remoteId, recipe);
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
        if (deadline.aborted) {
          error = new AutoDLError('TIMEOUT', 'AutoDL 请求超过单次执行时限。', 504);
          if (preventReplay) error.state = 'unknown';
        } else if (signal.aborted) {
          error = new AutoDLError('CANCELLED', 'AutoDL 请求已取消。', 499);
          if (preventReplay) error.state = 'unknown';
        }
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
