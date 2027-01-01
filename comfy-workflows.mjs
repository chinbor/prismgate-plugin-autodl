import { randomInt } from 'node:crypto';
import { AutoDLError } from './autodl-api.mjs';

const invalid = message => new AutoDLError('INPUT', message, 400);
const H3_REFERENCE = 'MiniMaxH3ReferenceToVideo';
const H3_LORAS = {
  ref2va: 'minimax_h3_ref2v_turbo_8step_v1.1_768p_comfyui_bf16.safetensors',
  fl2va: 'minimax_h3_fl2v_turbo_4step_v1.2_768p_comfyui_bf16.safetensors',
};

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
  const steps = h3 ? body.steps ?? (reference ? recipe.referenceSteps : recipe.steps) : recipe.steps;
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
  const graph = {};
  const add = (class_type, inputs) => {
    const id = String(Object.keys(graph).length + 1);
    graph[id] = { class_type, inputs };
    return [id, 0];
  };
  const { prompt, image, audio, last, width, height, steps } = input;
  const first = add('LoadImage', { image });
  const loadModel = unet_name => add('UNETLoader', { unet_name, weight_dtype: 'default' });
  const lora = (model, lora_name) => add('LoraLoaderModelOnly', { model, lora_name, strength_model: 1 });
  const clip = (clip_name, type) => add('CLIPLoader', { clip_name, type, device: 'default' });
  const vae = vae_name => add('VAELoader', { vae_name });
  const decode = (samples, decoder) => add('VAEDecode', { samples, vae: decoder });
  const encode = (encoder, text) => add('CLIPTextEncode', { clip: encoder, text });
  const video = (images, fps, audioTrack) => {
    const stream = add('CreateVideo', { images, fps, ...(audioTrack && { audio: audioTrack }) });
    add('SaveVideo', { video: stream, filename_prefix: 'prismgate/video', format: 'mp4', codec: 'auto' });
  };

  if (recipe.id === 'minimax-h3') {
    const mode = input.reference ? 'ref2va' : 'fl2va';
    const suffix = quantization === 'FP8' ? 'fp8_scaled' : 'int8_convrot';
    const base = quantization === 'GGUF'
      ? add('UnetLoaderGGUF', { unet_name: 'minimax_h3_' + mode + '_pruned-Q8_0.gguf' })
      : loadModel('minimax_h3_' + mode + '_pruned_' + suffix + '.safetensors');
    const model = lora(base, H3_LORAS[mode]);
    const decoder = vae('minimax_h3_video_vae_int8_convrot.safetensors');
    const audioVae = vae('minimax_h3_audio_vae_fp32.safetensors');
    const encoder = clip('qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'minimax');
    // H3 会向上补齐到 17k+5；先向下对齐，确保输出帧数不会越过时长上限。
    const length = 5 + 17 * Math.floor((input.duration * 24 - 5) / 17);
    const common = { clip: encoder, vae: decoder, prompt, width, height, length };
    const conditioning = input.reference
      ? add(H3_REFERENCE, {
          ...common, audio_vae: audioVae, ref_image_size: 'match',
          [autogrowPort(referenceInfo, 'ref_images', 'IMAGE')]: first,
          [autogrowPort(referenceInfo, 'ref_audios', 'AUDIO')]: add('LoadAudio', { audio }),
        })
      : add('MiniMaxH3ImageToVideo', {
          ...common, first_frame: first, ...(last && { last_frame: add('LoadImage', { image: last }) }),
        });
    const samples = add('SamplerCustomAdvanced', {
      noise: add('RandomNoise', { noise_seed: seed }),
      guider: add('BasicGuider', { model, conditioning }),
      sampler: add('KSamplerSelect', { sampler_name: 'res_multistep' }),
      sigmas: add('BasicScheduler', { model, scheduler: 'simple', steps, denoise: 1 }),
      latent_image: [conditioning[0], 1],
    });
    video(decode(samples, decoder), 24, add('VAEDecodeAudio', { samples, vae: audioVae }));
  } else if (recipe.id === 'qwen-image-edit') {
    const decoder = vae('qwen_image_vae.safetensors');
    const encoder = clip('qwen_2.5_vl_7b_fp8_scaled.safetensors', 'qwen_image');
    const checkpoint = loadModel('qwen_image_edit_fp8_e4m3fn.safetensors');
    const lightning = lora(checkpoint, 'Qwen-Image-Edit-Lightning-4steps-V1.0-bf16.safetensors');
    const model = add('CFGNorm', { model: add('ModelSamplingAuraFlow', { model: lightning, shift: 3 }), strength: 1 });
    const pixels = add('ImageScale', {
      image: first, upscale_method: 'lanczos', width, height, crop: 'center',
    });
    const edit = text => add('TextEncodeQwenImageEdit', { clip: encoder, vae: decoder, image: pixels, prompt: text });
    const samples = add('KSampler', {
      model, seed, steps, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
      positive: edit(prompt), negative: edit(''), latent_image: add('VAEEncode', { pixels, vae: decoder }),
    });
    add('SaveImage', { images: decode(samples, decoder), filename_prefix: 'prismgate/image' });
  } else {
    const decoder = vae('wan_2.1_vae.safetensors');
    const encoder = clip('umt5_xxl_fp8_e4m3fn_scaled.safetensors', 'wan');
    const fps = 16;
    const latent = add('WanImageToVideo', {
      positive: encode(encoder, prompt), negative: encode(encoder, ''), vae: decoder, start_image: first,
      width, height, length: 1 + 4 * Math.floor((input.duration * fps - 1) / 4), batch_size: 1,
    });
    const half = steps / 2;
    const stage = (level, start, end, samples) => {
      const base = loadModel('wan2.2_i2v_' + level + '_noise_14B_fp8_scaled.safetensors');
      const lightning = lora(base, 'wan2.2_i2v_lightx2v_4steps_lora_v1_' + level + '_noise.safetensors');
      return add('KSamplerAdvanced', {
        model: add('ModelSamplingSD3', { model: lightning, shift: 5 }),
        add_noise: start === 0 ? 'enable' : 'disable', noise_seed: seed, steps, cfg: 1,
        sampler_name: 'euler', scheduler: 'simple', start_at_step: start, end_at_step: end,
        return_with_leftover_noise: end < steps ? 'enable' : 'disable',
        positive: latent, negative: [latent[0], 1], latent_image: samples,
      });
    };
    video(decode(stage('low', half, steps, stage('high', 0, half, [latent[0], 2])), decoder), fps);
  }
  return graph;
}

export const referenceNode = H3_REFERENCE;
