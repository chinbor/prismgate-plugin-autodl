import { request } from 'node:https';

export const API = 'https://api.autodl.com';
const ROOT = API + '/api/v1/dev/';
const PRO = 'instance/pro/';

export class AutoDLError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = 'AUTODL_' + code;
    this.status = status;
  }
}

function unwrap(status, result, path, token) {
  const code = String(result?.code ?? '');
  if (status >= 200 && status < 300 && /^(success|0|200)$/i.test(code)) return result.data;
  const hint = [code, result?.msg, result?.message].join(' ');
  const clean = value => String(value ?? '').replaceAll(token.trim(), '[已隐藏]')
    .replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  const detail = [clean(code), clean(result?.msg || result?.message)].filter(Boolean).join(' · ');
  if (path === PRO + 'create' && status !== 401 &&
      (status === 403 || /无.*权限|权限不足|拒绝访问|企业认证|permission.?denied|access.?denied|forbidden|enterprise.?cert/i.test(hint)) &&
      !/invalid.?token|token.*(?:失效|过期|无效)/i.test(hint))
    throw new AutoDLError('CREATE_FORBIDDEN', '当前账号 AutoDL Pro API 自动建机需完成个人实名认证并开通「容器实例 Pro」权限（平台返回：' +
      (detail || 'HTTP ' + status) + '）；个人账号可在 AutoDL 网页端手动开机 4090D 实例，本插件将自动连接复用。', 403);
  const failure = (kind, message, httpStatus) =>
    new AutoDLError(kind, message + (detail ? '（平台返回：' + detail + '）' : ''), httpStatus);
  if (/实名|企业认证|real.?name|identity.?verif|enterprise.?cert/i.test(hint))
    throw failure('VERIFICATION_REQUIRED', '请先在 AutoDL 完成实名认证，弹性部署需要企业认证。', 403);
  if (/余额不足|欠费|insufficient.?(balance|fund|money|asset)|balance.*(low|enough|lack|insufficient)|no.?money/i.test(hint) || status === 402)
    throw failure('LOW_BALANCE', 'AutoDL 余额不足，请充值后重试。', 402);
  if (status === 429 || /限流|频率|too.?many.?requests|rate.?limit/i.test(hint))
    throw failure('RATE_LIMITED', 'AutoDL API 请求过于频繁，将尝试切换其他可用账号。', 429);
  if (/库存不足|售罄|无可用.*卡|out.?of.?stock|no.?available.?gpu|insufficient.?capacity/i.test(hint))
    throw failure('NO_STOCK', '当前区域 GPU 算力库存不足，可切换其他账号或区域重试。', 429);
  if (status === 401 || /token|unauth|auth.*fail|invalid.?key|未登录|登录失效|鉴权/i.test(hint))
    throw failure('INVALID_TOKEN', 'AutoDL 开发者 Token 无效或已过期，请在控制台重新获取。', 401);
  if (status === 403) throw failure('FORBIDDEN', 'AutoDL 拒绝访问，请检查认证和接口权限。', 403);
  if (!result || status >= 500) throw failure('NETWORK', 'AutoDL 响应异常，请在控制台检查实例计费状态。');
  throw failure('API_ERROR', 'AutoDL 接口失败（HTTP ' + status + '），请检查可用库存、参数和权限。');
}

// 官方 snapshot 使用带 JSON body 的 GET，Fetch 标准禁止该组合。
function snapshotRequest(url, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'GET', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, signal,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        data += chunk;
        if (data.length > 1024 * 1024) res.destroy(Error('实例详情过大'));
      });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, json: async () => JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function call(token, path, params, signal, method = 'POST') {
  if (!token?.trim()) throw new AutoDLError('INVALID_TOKEN', '缺少 AutoDL 开发者 Token。', 401);
  const headers = { Authorization: token.trim(), 'Content-Type': 'application/json' };
  const body = JSON.stringify(params);
  const timeout = AbortSignal.timeout(15000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const res = method === 'GET'
      ? await snapshotRequest(ROOT + path, headers, body, deadline)
      : await fetch(ROOT + path, { method, headers, body, signal: deadline, redirect: 'error' });
    const result = await res.json().catch(() => null);
    if (method === 'GET' && result?.code === 'RequestParameterIsWrong') {
      const query = new URLSearchParams(params);
      const retry = await fetch(ROOT + path + '?' + query, { headers, signal: deadline, redirect: 'error' });
      return unwrap(retry.status, await retry.json().catch(() => null), path, token);
    }
    return unwrap(res.status, result, path, token);
  } catch (err) {
    if (err instanceof AutoDLError) throw err;
    signal?.throwIfAborted();
    throw new AutoDLError('NETWORK', 'AutoDL 请求中断或超时，请在控制台确认实例状态。');
  }
}

export async function getWalletBalance(token, signal) {
  const data = await call(token, 'wallet/balance', {}, signal);
  const yuan = value => {
    if (!Number.isSafeInteger(value)) throw new AutoDLError('INVALID_BALANCE', 'AutoDL 余额数据无效，已停止调度。');
    return value / 1000;
  };
  return { assets: yuan(data?.assets), voucherBalance: yuan(data.voucher_balance ?? 0), accumulate: yuan(data.accumulate ?? 0) };
}

// 来自 Pro API 附录。列表可能只有规格 ID，没有 GPU 商品名和连接信息。
const gpuSpecs = new Map([
  ['v-48g', 'RTX 4090 48G'], ['v-48g-350w', 'RTX 3090 48G'], ['4090D', 'RTX 4090D'],
  ['h800', 'H800'], ['pro6000-p', 'RTX PRO 6000'], ['v-32g-p', 'RTX 4080S'], ['5090-p', 'RTX 5090'],
]);

export function normalizeInstance(row) {
  const r = { ...row, ...row.info };
  const spec = r.gpu_spec_uuid ?? r.gpuSpecUuid;
  const ssh = /^ssh -p (\d+) ([\w-]+)@([\w.-]+)$/.exec(r.ssh_command ?? '');
  const price = r.payg_price ?? r.price;
  return {
    uuid: r.uuid ?? r.instance_uuid ?? r.container_uuid,
    name: r.name ?? r.instance_name ?? '',
    status: String(r.status || '').toLowerCase(),
    startedAt: r.started_at?.Time ?? (typeof r.started_at === 'string' ? r.started_at : undefined),
    gpuName: r.gpu_name || r.gpu_type_name || r.snapshot_gpu_alias_name || r.gpu_alias_name || r.gpuName || gpuSpecs.get(spec) || spec || '',
    gpuSpecUuid: spec,
    gpuNum: Number(r.req_gpu_amount ?? r.gpu_num ?? r.gpuNum ?? 1),
    vramGb: Number(r.vram_gb ?? r.vramGb ?? 0),
    ramGb: Number(r.ram_gb ?? r.ramGb ?? 0),
    sshHost: r.proxy_host || r.ssh_host || r.sshHost || ssh?.[3],
    sshPort: Number(r.ssh_port || r.sshPort || ssh?.[1] || 22),
    sshUser: r.ssh_user || r.ssh_username || r.sshUser || ssh?.[2] || 'root',
    sshPassword: r.root_password || r.ssh_password || r.sshPassword,
    customServiceUrl: r.custom_service_url || r.customServiceUrl || r.service_6006_port_url,
    serviceDomain: r.service_6006_domain,
    pricePerHour: r.pricePerHour ?? r.price_per_hour ?? (Number.isFinite(price) ? price / 1000 : null),
  };
}

async function page(token, pageIndex, pageSize, signal) {
  const data = await call(token, PRO + 'list', { page_index: pageIndex, page_size: pageSize }, signal);
  const list = Array.isArray(data) ? data : data?.list;
  if (!Array.isArray(list) || list.some(r => !(r?.uuid || r?.instance_uuid) || !r.status))
    throw new AutoDLError('INVALID_LIST', 'AutoDL 实例列表无效，已阻止重复创建。');
  return { items: list.map(normalizeInstance), max: Number(data.max_page ?? Math.ceil((data.result_total ?? list.length) / pageSize)) };
}

export async function listProInstances(token, pageIndex = 1, pageSize = 50, signal) {
  return (await page(token, pageIndex, pageSize, signal)).items;
}

export async function allProInstances(token, signal) {
  const rows = [];
  for (let i = 1; i <= 100; i++) {
    const { items, max } = await page(token, i, 50, signal);
    rows.push(...items);
    if (i >= max) return rows;
  }
  throw new AutoDLError('PAGINATION', '实例列表分页异常，已中止调度。');
}

export async function snapshot(token, row, signal) {
  const data = await call(token, PRO + 'snapshot', { instance_uuid: row.uuid }, signal, 'GET');
  return normalizeInstance({
    ...row, ...data, uuid: row.uuid, status: row.status, started_at: row.startedAt,
    sshPort: data?.ssh_port || (data?.ssh_command ? undefined : row.sshPort),
    sshUser: data?.ssh_user || (data?.ssh_command ? undefined : row.sshUser),
  });
}

export async function createProInstance(token, params, signal) {
  const data = await call(token, PRO + 'create', {
    req_gpu_amount: 1, expand_system_disk_by_gb: 0, cuda_v_from: 118, ...params,
  }, signal);
  return resourceId(data, 'instance_uuid');
}

function resourceId(data, field) {
  const id = typeof data === 'string' ? data : data?.[field] || data?.uuid;
  if (!id || typeof id !== 'string')
    throw new AutoDLError('MISSING_ID', '创建响应缺少资源 ID，请立即在 AutoDL 控制台检查计费状态。');
  return id;
}

export const powerOnProInstance = (token, uuid, signal) =>
  call(token, PRO + 'power_on', { instance_uuid: uuid, payload: 'gpu' }, signal);
export const powerOffProInstance = (token, uuid, signal) =>
  call(token, PRO + 'power_off', { instance_uuid: uuid }, signal);

export async function createDeployment(token, config, signal) {
  if (config?.enabled !== true || !config.container_template)
    throw new AutoDLError('CONFIG', '请显式启用企业弹性部署并填写容器模板。', 400);
  return resourceId(await call(token, 'deployment', {
    name: config.name, deployment_type: 'Container', reuse_container: false,
    container_template: config.container_template,
  }, signal), 'deployment_uuid');
}

export async function deploymentContainers(token, uuid, signal) {
  const data = await call(token, 'deployment/container/list', {
    deployment_uuid: uuid, page_index: 1, page_size: 10,
  }, signal);
  return data.list.map(normalizeInstance);
}

export const stopDeployment = (token, uuid) =>
  call(token, 'deployment/operate', { deployment_uuid: uuid, operate: 'stop' }, undefined, 'PUT');
