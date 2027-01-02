import { readFileSync } from 'node:fs';
import { AutoDLError } from './autodl-api.mjs';

export const TEMPLATES = JSON.parse(readFileSync(new URL('./templates.json', import.meta.url), 'utf8'));

export function listTemplates() {
  return TEMPLATES;
}

export function defaultTemplate() {
  return TEMPLATES.find(item => item.default) || TEMPLATES[0];
}

export function getTemplate(id) {
  if (id == null || String(id).trim() === '') return defaultTemplate();
  const normalized = String(id).trim();
  return TEMPLATES.find(item => item.id === normalized) || null;
}

export function requireTemplate(id) {
  const tpl = getTemplate(id);
  if (!tpl) {
    throw new AutoDLError(
      'UNKNOWN_TEMPLATE',
      '未知的 AutoDL 模板：' + String(id) + '，请在账号设置中选择有效模板。',
      400,
    );
  }
  return tpl;
}

export function templateForAccount(account) {
  const id = account?.meta?.templateId;
  return getTemplate(id) || defaultTemplate();
}

export function templateOwnedAppUuid(template) {
  return typeof template?.image?.applicationUuid === 'string' ? template.image.applicationUuid.trim() : '';
}

export function templatePrivateImageUuid(template) {
  return typeof template?.image?.privateImageUuid === 'string' ? template.image.privateImageUuid.trim() : '';
}

export function templateFallbackAppUuid(template) {
  return typeof template?.image?.fallbackApplicationUuid === 'string'
    ? template.image.fallbackApplicationUuid.trim()
    : '';
}

/**
 * 解析模板的建机镜像策略：
 * 1. 已填写自有社区应用 UUID（template.image.applicationUuid）→ owned-app，按配置跳过增量安装脚本；
 * 2. 否则若当前账号持有 finished 状态的对应私有镜像 → private-image（同时携带公开底座以便平台接口不支持时平滑降级）；
 * 3. 否则使用公开社区应用底座（fallbackApplicationUuid）→ fallback-app + 执行模板内置幂等增量安装脚本；
 * 4. 三者均缺失时报错 AUTODL_IMAGE_UNSET。
 */
export function resolveImagePlan(template, privateImages = []) {
  const ownedUuid = templateOwnedAppUuid(template);
  const ownedVersion = template?.image?.applicationVersion || 'latest';
  const fallbackUuid = templateFallbackAppUuid(template);
  const fallbackVersion = template?.image?.fallbackApplicationVersion || 'latest';
  const skipBootstrapOnOwned = template?.provision?.skipWhenOwnedApplication !== false;

  if (ownedUuid) {
    return {
      mode: 'owned-app',
      applicationUuid: ownedUuid,
      applicationVersion: ownedVersion,
      imageUuid: '',
      requiresBootstrap: !skipBootstrapOnOwned && Boolean(template?.provision?.scriptId),
      fallback: null,
    };
  }

  const fallbackPlan = fallbackUuid
    ? {
        mode: 'fallback-app',
        applicationUuid: fallbackUuid,
        applicationVersion: fallbackVersion,
        imageUuid: '',
        requiresBootstrap: Boolean(template?.provision?.scriptId),
        fallback: null,
      }
    : null;

  const privUuid = templatePrivateImageUuid(template);
  if (privUuid && Array.isArray(privateImages)) {
    const matched = privateImages.find(item => item?.imageUuid === privUuid && item?.status === 'finished');
    if (matched) {
      return {
        mode: 'private-image',
        applicationUuid: '',
        applicationVersion: '',
        imageUuid: privUuid,
        requiresBootstrap: false,
        fallback: fallbackPlan,
      };
    }
  }

  if (fallbackPlan) return fallbackPlan;

  throw new AutoDLError(
    'IMAGE_UNSET',
    '模板 ' + template.id + ' 未配置自有应用镜像 UUID，也未配置可用的公开应用底座，无法自动建机。',
    503,
  );
}

export function matchesTemplateGpu(row, template) {
  if (!row?.uuid) return false;
  const spec = template?.machine?.gpuSpecUuid;
  if (spec && row.gpuSpecUuid) return row.gpuSpecUuid === spec;
  const preferred = Array.isArray(template?.machine?.preferredGpus) ? template.machine.preferredGpus : [];
  if (!preferred.length) return true;
  const name = String(row.gpuName || '').toLowerCase();
  return preferred.some(item => name.includes(String(item).toLowerCase()));
}

export function matchesTemplateInstance(row, template) {
  if (!matchesTemplateGpu(row, template)) return false;
  if (!['running', 'shutdown', 'starting', 'stopping'].includes(row.status)) return false;
  return true;
}

export function rankTemplateInstance(row, template, boundUuid = '') {
  let score = 0;
  if (boundUuid && row.uuid === boundUuid) score += 16;
  const ownedUuid = templateOwnedAppUuid(template);
  if (ownedUuid && row.applicationUuid === ownedUuid) score += 8;
  const privUuid = templatePrivateImageUuid(template);
  if (privUuid && row.imageUuid === privUuid) score += 6;
  const fallbackUuid = templateFallbackAppUuid(template);
  if (fallbackUuid && row.applicationUuid === fallbackUuid) score += 4;
  const prefix = template?.machine?.instanceNamePrefix;
  if (prefix && row.name?.startsWith(prefix)) score += 2;
  if (row.status === 'running') score += 1;
  return score;
}

export function evaluateObjectInfo(template, objectInfo) {
  const available = objectInfo && typeof objectInfo === 'object' ? objectInfo : {};
  const modelIds = Array.isArray(template?.models) ? template.models : [];
  const requirements = template?.modelRequirements || {};
  const verifiedModels = [];
  const missingByModel = {};
  for (const modelId of modelIds) {
    const requiredNodes = Array.isArray(requirements[modelId]) ? requirements[modelId] : [];
    const missing = requiredNodes.filter(node => !Object.prototype.hasOwnProperty.call(available, node));
    if (!missing.length) verifiedModels.push(modelId);
    else missingByModel[modelId] = missing;
  }
  return {
    templateId: template.id,
    verifiedModels,
    missingByModel,
    checkedAt: Date.now(),
  };
}
