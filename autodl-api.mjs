import { request } from 'node:https';

export const API = 'https://www.autodl.art';
const ROOT = API + '/api/v1/adl_dev/dev/';
const PRO = 'instance/pro/';

/** AutoDL.art 应用实例 GPU 规格。5090-32G 性能型。 */
export const GPU_SPEC_UUID = '5090-p';

/**
 * 社区应用与私有镜像标识：
 * - `uuid`：社区应用镜像发布通过后填入正式应用 UUID，所有账号自动按社区应用建机。
 * - `privateImageUuid`：社区发布前已定稿验收的 5090 私有镜像（short-drama-5090-v2），
 *   当 `uuid` 为空时，插件优先复用账号已有 5090 实例，其次在持有该私有镜像时尝试按私有镜像建机。
 */
export const APPLICATION = {
  uuid: '',
  version: 'latest',
  privateImageUuid: 'image-a8830fafba',
  privateImageName: 'short-drama-5090-v2',
};
export const APPLICATION_VERSION = APPLICATION.version;
export const INSTANCE_NAME_PREFIX = 'prismgate-5090';

export function applicationUuid() {
  return typeof APPLICATION.uuid === 'string' ? APPLICATION.uuid.trim() : '';
}

export function privateImageUuid() {
  return typeof APPLICATION.privateImageUuid === 'string' ? APPLICATION.privateImageUuid.trim() : '';
}

export function requireApplicationUuid() {
  const uuid = applicationUuid();
  if (!uuid) {
    const fallback = privateImageUuid();
    throw new AutoDLError(
      'IMAGE_UNSET',
      '社区应用镜像尚未发布（APPLICATION.uuid 仍为空），且当前账号没有可复用的 RTX 5090 实例' +
        (fallback ? '或可用的私有镜像 ' + fallback : '') +
        '。请先在控制台准备 5090 实例，或等待社区镜像发布后再建机。',
      503,
    );
  }
  return uuid;
}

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
    throw new AutoDLError('CREATE_FORBIDDEN', '当前账号创建 AutoDL.art 应用实例需要完成实名认证并开通对应权限（平台返回：' +
      (detail || 'HTTP ' + status) + '）。', 403);
  const failure = (kind, message, httpStatus) =>
    new AutoDLError(kind, message + (detail ? '（平台返回：' + detail + '）' : ''), httpStatus);
  if (/实名|企业认证|real.?name|identity.?verif|enterprise.?cert/i.test(hint))
    throw failure('VERIFICATION_REQUIRED', '请先在 AutoDL 完成实名认证。', 403);
  if (/余额不足|欠费|insufficient.?(balance|fund|money|asset)|balance.*(low|enough|lack|insufficient)|no.?money/i.test(hint) || status === 402)
    throw failure('LOW_BALANCE', 'AutoDL 余额不足，请充值后重试。', 402);
  if (status === 429 || /限流|频率|too.?many.?requests|rate.?limit/i.test(hint))
    throw failure('RATE_LIMITED', 'AutoDL API 请求过于频繁。', 429);
  if (/库存不足|售罄|无可用.*卡|out.?of.?stock|no.?available.?gpu|insufficient.?capacity/i.test(hint))
    throw failure('NO_STOCK', '当前区域 GPU 算力库存不足。', 429);
  if (status === 401 || /token|unauth|auth.*fail|invalid.?key|未登录|登录失效|登录超时|鉴权/i.test(hint))
    throw failure('INVALID_TOKEN', 'AutoDL 开发者 Token 无效或已过期，请在控制台重新获取。', 401);
  if (status === 403) throw failure('FORBIDDEN', 'AutoDL 拒绝访问，请检查认证和接口权限。', 403);
  if (!result || status >= 500) throw failure('NETWORK', 'AutoDL 响应异常，请在控制台检查实例计费状态。');
  throw failure('API_ERROR', 'AutoDL 接口失败（HTTP ' + status + '），请检查可用库存、参数和权限。');
}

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
  const body = JSON.stringify(params ?? {});
  const timeout = AbortSignal.timeout(15000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    if (method === 'GET') {
      const query = new URLSearchParams(params);
      const get = await fetch(ROOT + path + '?' + query, { headers, signal: deadline, redirect: 'error' });
      const getResult = await get.json().catch(() => null);
      if (get.ok && /^(success|0|200)$/i.test(String(getResult?.code ?? '')))
        return unwrap(get.status, getResult, path, token);
      const retry = await snapshotRequest(ROOT + path, headers, body, deadline);
      return unwrap(retry.status, await retry.json().catch(() => null), path, token);
    }
    const res = await fetch(ROOT + path, { method, headers, body, signal: deadline, redirect: 'error' });
    return unwrap(res.status, await res.json().catch(() => null), path, token);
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

const gpuSpecs = new Map([
  ['v-48g', 'RTX 4090 48G'], ['v-48g-350w', 'RTX 3090 48G'], ['4090D', 'RTX 4090D'],
  ['h800', 'H800'], ['pro6000-p', 'RTX PRO 6000'], ['v-32g-p', 'RTX 4080S'], ['5090-p', 'RTX 5090'],
]);

export function normalizeInstance(row) {
  const r = { ...row, ...row.info };
  const spec = r.gpu_spec_uuid ?? r.gpuSpecUuid;
  const app = r.cg_application_info || r.application_info || {};
  const ssh = /^ssh -p (\d+) ([\w-]+)@([\w.-]+)$/.exec(r.ssh_command ?? '');
  const price = r.payg_price ?? r.price;
  return {
    uuid: r.uuid ?? r.instance_uuid ?? r.container_uuid,
    name: r.name ?? r.instance_name ?? '',
    status: String(r.status || '').toLowerCase(),
    startedAt: r.started_at?.Time ?? (typeof r.started_at === 'string' ? r.started_at : undefined),
    gpuName: r.gpu_name || r.gpu_type_name || r.snapshot_gpu_alias_name || r.gpu_alias_name || r.gpuName || gpuSpecs.get(spec) || spec || '',
    gpuSpecUuid: spec,
    applicationUuid: app.application_uuid || r.application_uuid || r.applicationUuid || '',
    imageUuid: r.image_uuid || r.imageUuid || r.snapshot_image_uuid || '',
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
    ...row, ...data, uuid: row.uuid, status: data?.status || row.status, started_at: data?.started_at || row.startedAt,
    sshPort: data?.ssh_port || (data?.ssh_command ? undefined : row.sshPort),
    sshUser: data?.ssh_user || (data?.ssh_command ? undefined : row.sshUser),
  });
}

export async function instanceStatus(token, uuid, signal) {
  const data = await call(token, PRO + 'status', { instance_uuid: uuid }, signal, 'GET');
  return String(data || '').toLowerCase();
}

export async function createProInstance(token, params, signal) {
  const data = await call(token, PRO + 'create', {
    req_gpu_amount: 1, expand_system_disk_by_gb: 0, ...params,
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

export async function listPrivateImages(token, signal) {
  const data = await call(token, PRO + 'image/private/list', { page_index: 1, page_size: 50 }, signal);
  const list = Array.isArray(data) ? data : data?.list;
  if (!Array.isArray(list)) return [];
  return list.map(item => ({
    imageUuid: item?.image_uuid || item?.uuid || '',
    name: item?.name || '',
    status: String(item?.status || '').toLowerCase(),
    imageSize: Number(item?.image_size || 0),
    createAt: item?.create_at || '',
  })).filter(item => Boolean(item.imageUuid));
}

export function is5090Instance(row) {
  if (!row?.uuid) return false;
  if (row.gpuSpecUuid) return row.gpuSpecUuid === GPU_SPEC_UUID;
  return /5090/i.test(String(row.gpuName || ''));
}

export function matchesLockedInstance(row, imageUuid = applicationUuid()) {
  if (!is5090Instance(row)) return false;
  if (!['running', 'shutdown', 'starting', 'stopping'].includes(row.status)) return false;
  if (imageUuid && row.applicationUuid && row.applicationUuid !== imageUuid) return false;
  return true;
}

export function findInstanceByIdOrShort(rows, rawId) {
  const needle = typeof rawId === 'string' ? rawId.trim() : '';
  if (!needle) return null;
  const exact = rows.find(item => item.uuid === needle);
  if (exact) return exact;
  const lowered = needle.toLowerCase();
  const shortMatches = rows.filter(item =>
    String(item.uuid || '').toLowerCase().startsWith(lowered) ||
    String(item.uuid || '').toLowerCase().replace(/^pro-/, '').startsWith(lowered));
  if (shortMatches.length === 1) return shortMatches[0];
  if (shortMatches.length > 1) {
    throw new AutoDLError(
      'AMBIGUOUS_INSTANCE',
      '实例短 ID "' + needle + '" 匹配到多台实例，请填写完整实例 UUID。',
      400,
    );
  }
  return null;
}
