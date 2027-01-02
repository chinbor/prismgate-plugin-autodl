import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AutoDLError } from './autodl-api.mjs';

const invalid = message => new AutoDLError('INPUT', message, 400);
const H3_REFERENCE = 'MiniMaxH3ReferenceToVideo';
const TEMPLATES = {
  h3i2v: JSON.parse(readFileSync(new URL('./workflows/01-minimax-h3-i2v.json', import.meta.url), 'utf8')),
  h3ref: JSON.parse(readFileSync(new URL('./workflows/02-minimax-h3-ref2va-lipsync.json', import.meta.url), 'utf8')),
  qwen: JSON.parse(readFileSync(new URL('./workflows/03-qwen-image-edit-2511.json', import.meta.url), 'utf8')),
  wan: JSON.parse(readFileSync(new URL('./workflows/04-wan22-i2v.json', import.meta.url), 'utf8')),
};

const clone = graph => structuredClone(graph);
const longestSide = (input, fallback) => Math.max(input.width || 0, input.height || 0) || fallback;

export function prepareInputs(recipe, body) {
  const prompt = body.prompt ?? body.input ?? body.messages?.at(-1)?.content;
  if (typeof prompt !== 'string' || !prompt.trim()) throw invalid('缺少提示词。');
  const image = body.image ?? body.image_url ?? body.first_frame ?? body.start_image ??
    body.ref_image ?? body.reference_image ?? body.images?.[0];
  const audio = body.audio ?? body.ref_audio ?? body.reference_audio ?? body.audio_url;
  const last = body.last_frame ?? body.last_image ?? body.end_image;
  const h3 = recipe.id === 'minimax-h3';
  const reference = h3 && audio != null;
  if (!h3 && audio != null) throw invalid('该模型不支持参考音频。');
  if (last != null && (!h3 || reference)) throw invalid('尾帧仅适用于 MiniMax H3 首尾帧路径。');
  const rawSize = body.size || recipe.size;
  const [, w, h] = typeof rawSize === 'string' ? /^(\d{3,4})x(\d{3,4})$/i.exec(rawSize) || [] : [];
  const width = Number(w);
  const height = Number(h);
  const stride = recipe.category === 'video' ? (h3 ? 32 : 16) : 8;
  if (![width, height].every(x => x >= 128 && x <= 1536 && x % stride === 0))
    throw invalid('尺寸无效，请使用符合模型对齐要求的宽x高。');
  const duration = Number(body.duration ?? 5);
  const limit = reference ? recipe.maxDurationSec : 15;
  if (recipe.category === 'video' && (!Number.isFinite(duration) || duration < 1 || duration > limit))
    throw invalid('视频时长必须在 1 至 ' + limit + ' 秒之间。');
  const fallbackSteps = h3 ? (reference ? recipe.referenceSteps : 25)
    : recipe.id === 'wan2.2-i2v-a14b' ? 8 : recipe.steps;
  const steps = body.steps ?? fallbackSteps;
  if (!Number.isInteger(steps) || steps < 1 || steps > 50) throw invalid('steps 必须为 1 至 50 的整数。');
  return { prompt: prompt.trim(), image, audio, last, reference, width, height, duration, steps };
}

export function autogrowPort(info, group, type) {
  const inputs = { ...info?.input?.required, ...info?.input?.optional };
  const prefix = group + '.';
  const valid = name => typeof name === 'string' && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(name);
  const flat = Object.entries(inputs).find(([name, spec]) =>
    name.startsWith(prefix) && valid(name.slice(prefix.length)) && spec?.[0] === type);
  if (flat) return flat[0];
  const [kind, options] = inputs[group] || [];
  const template = options?.template;
  if (kind === 'AUTOGROW' && template) {
    const fields = { ...template.input?.required, ...template.input?.optional };
    const name = template.names?.[0] ?? (typeof template.prefix === 'string' ? template.prefix + '0' : undefined);
    if (valid(name) && Object.values(fields).some(spec => spec?.[0] === type)) return prefix + name;
  }
  throw new AutoDLError('COMFY_SCHEMA', 'ComfyUI 缺少所需的 v3 参考媒体端口，请更新实例镜像。');
}

export function workflow(recipe, input, quantization, referenceInfo, seed = randomInt(2 ** 32)) {
  if (recipe.id === 'minimax-h3' && input.reference) {
    const graph = clone(TEMPLATES.h3ref);
    graph['233'].inputs.image = input.image;
    graph['155'].inputs.audio = input.audio;
    graph['155'].inputs.duration = input.duration;
    graph['202'].inputs['自定义宽'] = input.width;
    graph['202'].inputs['自定义高'] = input.height;
    graph['124'].inputs.steps = input.steps ?? 8;
    graph['129'].inputs.noise_seed = seed;
    graph['187'].inputs.text = input.prompt;
    return graph;
  }
  if (recipe.id === 'minimax-h3') {
    const graph = clone(TEMPLATES.h3i2v);
    graph['114'].inputs.image = input.image;
    graph['139'].inputs.prompt = input.prompt;
    graph['122'].inputs['自定义宽'] = input.width;
    graph['122'].inputs['自定义高'] = input.height;
    graph['141'].inputs.value = input.duration;
    graph['133'].inputs.steps = input.steps ?? 25;
    graph['137'].inputs.noise_seed = seed;
    if (input.last) graph['144'].inputs.image = input.last;
    else {
      delete graph['139'].inputs.last_frame;
      delete graph['144'];
    }
    return graph;
  }
  if (recipe.id === 'qwen-image-edit') {
    const graph = clone(TEMPLATES.qwen);
    graph['1'].inputs.image = input.image;
    graph['9'].inputs.prompt = input.prompt;
    graph['2'].inputs.scale_to_length = longestSide(input, 1536);
    graph['12'].inputs.steps = input.steps ?? 4;
    graph['12'].inputs.seed = seed;
    return graph;
  }
  const graph = clone(TEMPLATES.wan);
  graph['145'].inputs.image = input.image;
  graph['119'].inputs.text = input.prompt;
  graph['144'].inputs.value = longestSide(input, 1024);
  graph['153'].inputs.Number = String(input.duration);
  graph['160'].inputs.value = input.steps ?? 8;
  graph['132'].inputs.seed = seed;
  graph['142'].inputs.seed = seed + 1;
  return graph;
}

export const referenceNode = H3_REFERENCE;
