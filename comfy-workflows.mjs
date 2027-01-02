import { randomInt } from 'node:crypto';
import { AutoDLError } from './autodl-api.mjs';

const invalid = message => new AutoDLError('INPUT', message, 400);
const H3_REFERENCE = 'DenoMiniMaxH3ReferenceToVideo';
const DEFAULT_WAN_NEGATIVE =
  '色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走';

function parseExplicitSize(rawSize, stride, maxSide = 1536) {
  const [, w, h] = typeof rawSize === 'string' ? /^(\d{3,4})x(\d{3,4})$/i.exec(rawSize.trim()) || [] : [];
  const width = Number(w);
  const height = Number(h);
  if (![width, height].every(x => Number.isInteger(x) && x >= 128 && x <= maxSide && x % stride === 0)) {
    throw invalid('尺寸无效，请使用符合模型对齐要求（步长 ' + stride + '，128–' + maxSide + '）的宽x高。');
  }
  return { width, height };
}

function parseLongestSide(raw, fallback, min = 256, max = 2048) {
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw invalid('最长边参数无效，须为 ' + min + ' 至 ' + max + ' 的整数。');
  }
  return value;
}

export function prepareInputs(recipe, body = {}) {
  const prompt = body.prompt ?? body.input ?? body.messages?.at(-1)?.content;
  if (typeof prompt !== 'string' || !prompt.trim()) throw invalid('缺少提示词。');
  const image = body.image ?? body.image_url ?? body.first_frame ?? body.start_image ??
    body.ref_image ?? body.reference_image ?? body.images?.[0];
  const audio = body.audio ?? body.ref_audio ?? body.reference_audio ?? body.audio_url;
  const last = body.last_frame ?? body.last_image ?? body.end_image;
  const h3i2v = recipe.id === 'minimax-h3';
  const ref2va = recipe.id === 'minimax-h3-ref2va';
  if (!image) throw invalid('缺少参考图。');
  if (ref2va && audio == null) throw invalid('口型同步需要参考音频。');
  if (!ref2va && audio != null) throw invalid('该模型不支持参考音频。');
  if (last != null && !h3i2v) throw invalid('尾帧仅适用于 MiniMax H3 图生视频。');

  const stride = recipe.category === 'video' ? 32 : 8;
  let width = null;
  let height = null;
  let longestSide = null;
  if (body.size != null && body.size !== '') {
    ({ width, height } = parseExplicitSize(body.size, stride));
  } else if (typeof recipe.size === 'string' && recipe.size) {
    ({ width, height } = parseExplicitSize(recipe.size, stride));
  } else {
    longestSide = parseLongestSide(
      body.longest_side ?? body.longestSide,
      recipe.longestSide ?? (recipe.id === 'qwen-image-edit' ? 1536 : 1024),
    );
  }

  const duration = Number(body.duration ?? recipe.duration ?? 5);
  const limit = recipe.maxDurationSec ?? 15;
  if (recipe.category === 'video' && (!Number.isFinite(duration) || duration < 1 || duration > limit))
    throw invalid('视频时长必须在 1 至 ' + limit + ' 秒之间。');

  const negativePrompt = typeof body.negative_prompt === 'string'
    ? body.negative_prompt
    : (recipe.id === 'wan2.2-i2v' ? DEFAULT_WAN_NEGATIVE : '');

  return {
    prompt: prompt.trim(),
    negativePrompt,
    image,
    audio,
    last,
    width,
    height,
    longestSide,
    duration,
    steps: recipe.steps,
  };
}

export function autogrowPort(info, group, type, fallback = null) {
  if (!info && fallback) return fallback;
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

export function h3FrameLength(duration) {
  const raw = Math.max(5, Math.round(duration * 24));
  return 5 + 17 * Math.ceil((raw - 5) / 17);
}

export function workflow(recipe, input, _quantization, referenceInfo, seed = randomInt(2 ** 32)) {
  const graph = {};
  const add = (class_type, inputs) => {
    const id = String(Object.keys(graph).length + 1);
    graph[id] = { class_type, inputs };
    return [id, 0];
  };
  const { prompt, negativePrompt, image, audio, last, width, height, longestSide, duration, steps } = input;
  const first = add('LoadImage', { image });
  const loadModel = (unet_name, weight_dtype = 'default') => add('UNETLoader', { unet_name, weight_dtype });
  const clip = (clip_name, type) => add('CLIPLoader', { clip_name, type, device: 'default' });
  const vae = vae_name => add('VAELoader', { vae_name });
  const decode = (samples, decoder) => add('VAEDecode', { samples, vae: decoder });

  if (recipe.id === 'minimax-h3') {
    let model = loadModel('minimax/minimax_h3_fl2va_pruned_int8_convrot.safetensors');
    model = add('MiniMaxChunkFeedForward', { model, chunks: 2, seq_threshold: 4096 });
    model = add('MiniMaxLowVRAMAttention', { model, head_chunks: 4 });
    const decoder = vae('minimax_h3_video_vae_fp16.safetensors');
    const audioVae = vae('minimax_h3_audio_vae_fp32.safetensors');
    const encoder = clip('qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'minimax');
    const conditioning = add('MiniMaxH3ImageToVideo', {
      prompt,
      width: width ?? 864,
      height: height ?? 480,
      length: h3FrameLength(duration ?? 5),
      clip: encoder,
      vae: decoder,
      first_frame: first,
      ...(last && { last_frame: add('LoadImage', { image: last }) }),
    });
    const baseSigmas = add('BasicScheduler', {
      model,
      scheduler: recipe.scheduler || 'simple',
      steps: steps ?? 25,
      denoise: 1,
    });
    const sigmas = add('H3SigmaRefiner', {
      sigmas: baseSigmas,
      extra_steps: recipe.refineSteps ?? 2,
      start_at_sigma: recipe.refineSigma ?? 0.65,
      end_at_sigma: recipe.refineEndSigma ?? 0,
      spacing: recipe.refineSpacing || 'cosine',
    });
    const samples = add('SamplerCustomAdvanced', {
      noise: add('RandomNoise', { noise_seed: seed }),
      guider: add('BasicGuider', { model, conditioning }),
      sampler: add('KSamplerSelect', { sampler_name: recipe.sampler || 'res_multistep' }),
      sigmas,
      latent_image: [conditioning[0], 1],
    });
    const cleanedSamples = add('VRAMCleanup', { offload_model: true, offload_cache: true, anything: samples });
    const images = decode(cleanedSamples, decoder);
    const audioTrack = add('VAEDecodeAudio', { samples: cleanedSamples, vae: audioVae });
    const stream = add('CreateVideo', { fps: recipe.fps ?? 24, bit_depth: 8, images, audio: audioTrack });
    const cleanedVideo = add('RAMCleanup', {
      clean_file_cache: true, clean_processes: true, clean_dlls: true, retry_times: 3, anything: stream,
    });
    add('SaveVideo', { video: cleanedVideo, filename_prefix: 'prismgate/h3-i2v', format: 'mp4', codec: 'auto' });
  } else if (recipe.id === 'minimax-h3-ref2va') {
    const fps = recipe.fps ?? 24;
    const refDuration = duration ?? 5;
    let model = loadModel('minimax/minimax_h3_ref2va_pruned_int8_convrot.safetensors');
    model = add('ModelAttentionBackend', { attention: 'comfy kitchen attention', model });
    model = add('LoraLoaderModelOnly', {
      lora_name: 'minimax/minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors',
      strength_model: recipe.loraStrength ?? 0.75,
      model,
    });
    model = add('MiniMaxLowVRAMAttention', { head_chunks: 4, model });
    model = add('MiniMaxChunkFeedForward', { chunks: 2, seq_threshold: 4096, model });
    const decoder = vae('minimax_h3_video_vae_fp16.safetensors');
    const audioVae = vae('minimax_h3_audio_vae_fp32.safetensors');
    const encoder = clip('qwen3vl_32b_minimax_h3_int8_convrot.safetensors', 'minimax');
    const refImages = add('ZealmanH3LoadImageToRefImages', {
      fps,
      video_trim_seconds: 10,
      audio_trim_seconds: 10,
      image_max_side: 2048,
      video_max_side: 1024,
      image_1: first,
    });
    const loadedAudio = add('VHS_LoadAudioUpload', {
      audio,
      start_time: 0,
      duration: refDuration,
    });
    const audioPort = autogrowPort(referenceInfo, 'ref_audios', 'AUDIO', 'ref_audios.ref_audio_0');
    const conditioning = add(H3_REFERENCE, {
      prompt,
      width: width ?? 768,
      height: height ?? 1344,
      length: h3FrameLength(refDuration),
      ref_image_size: 'max',
      clip: encoder,
      vae: decoder,
      audio_vae: audioVae,
      ref_images: refImages,
      [audioPort]: loadedAudio,
    });
    const baseSigmas = add('BasicScheduler', {
      model,
      scheduler: recipe.scheduler || 'beta',
      steps: steps ?? 8,
      denoise: 1,
    });
    const sigmas = add('H3SigmaRefiner', {
      sigmas: baseSigmas,
      extra_steps: recipe.refineSteps ?? 2,
      start_at_sigma: recipe.refineSigma ?? 0.65,
      end_at_sigma: recipe.refineEndSigma ?? 0,
      spacing: recipe.refineSpacing || 'cosine',
    });
    const samples = add('SamplerCustomAdvanced', {
      noise: add('RandomNoise', { noise_seed: seed }),
      guider: add('BasicGuider', { model, conditioning }),
      sampler: add('KSamplerSelect', { sampler_name: recipe.sampler || 'euler' }),
      sigmas,
      latent_image: [conditioning[0], 1],
    });
    const cleanedSamples = add('VRAMCleanup', { offload_model: true, offload_cache: true, anything: samples });
    const images = decode(cleanedSamples, decoder);
    const cleanedImages = add('RAMCleanup', {
      clean_file_cache: true, clean_processes: true, clean_dlls: true, retry_times: 3, anything: images,
    });
    add('VHS_VideoCombine', {
      frame_rate: fps,
      loop_count: 0,
      filename_prefix: 'prismgate/h3-ref2va',
      format: 'video/h264-mp4',
      pix_fmt: 'yuv420p',
      crf: 16,
      save_metadata: false,
      trim_to_audio: false,
      pingpong: false,
      save_output: true,
      images: cleanedImages,
      audio: loadedAudio,
    });
  } else if (recipe.id === 'qwen-image-edit') {
    const pixels = width && height
      ? add('ImageScale', {
          image: first, upscale_method: 'lanczos', width, height, crop: 'center',
        })
      : add('LayerUtility: ImageScaleByAspectRatio V2', {
          aspect_ratio: 'original',
          proportional_width: 1,
          proportional_height: 1,
          fit: 'letterbox',
          method: 'lanczos',
          round_to_multiple: '8',
          scale_to_side: 'longest',
          scale_to_length: longestSide ?? recipe.longestSide ?? 1536,
          background_color: '#000000',
          image: first,
        });
    let model = loadModel('qwen/qwen_image_edit_2511_fp8mixed.safetensors', 'fp8_e4m3fn');
    model = add('LoraLoaderModelOnly', {
      model,
      lora_name: 'Qwen/Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors',
      strength_model: 1,
    });
    model = add('LoraLoaderModelOnly', {
      model,
      lora_name: 'Qwen/Qwen-Image-Edit-F2P.safetensors',
      strength_model: recipe.f2pStrength ?? 0.25,
    });
    model = add('CFGNorm', { model, strength: 1 });
    const encoder = clip('qwen_2.5_vl_7b_fp8_scaled.safetensors', 'qwen_image');
    const decoder = vae('qwen_image_vae.safetensors');
    const edit = text => add('TextEncodeQwenImageEditPlus', {
      clip: encoder, prompt: text, vae: decoder, image1: pixels,
    });
    const samples = add('KSampler', {
      model,
      seed,
      steps: steps ?? 4,
      cfg: recipe.cfg ?? 1,
      sampler_name: recipe.sampler || 'euler_ancestral',
      scheduler: recipe.scheduler || 'simple',
      denoise: 1,
      positive: edit(prompt),
      negative: edit(''),
      latent_image: add('VAEEncode', { pixels, vae: decoder }),
    });
    add('SaveImage', { images: decode(samples, decoder), filename_prefix: 'prismgate/qwen-edit' });
  } else if (recipe.id === 'wan2.2-i2v') {
    const fps = recipe.fps ?? 24;
    const totalSteps = steps ?? 8;
    const half = Math.floor(totalSteps / 2);
    const numFrames = Math.round((duration ?? 5) * fps) + 1;
    const scaled = width && height
      ? add('ImageScale', {
          image: first, upscale_method: 'bicubic', width, height, crop: 'center',
        })
      : add('LayerUtility: ImageScaleByAspectRatio V2', {
          aspect_ratio: 'original',
          proportional_width: 1,
          proportional_height: 1,
          fit: 'crop',
          method: 'bicubic',
          round_to_multiple: '32',
          scale_to_side: 'longest',
          scale_to_length: longestSide ?? recipe.longestSide ?? 1024,
          background_color: '#000000',
          image: first,
        });
    const encodeWidth = width ?? [scaled[0], 3];
    const encodeHeight = height ?? [scaled[0], 4];

    const loaderSwap = add('WanVideoBlockSwap', {
      blocks_to_swap: 40,
      offload_img_emb: false,
      offload_txt_emb: false,
      use_non_blocking: true,
      vace_blocks_to_swap: 0,
      prefetch_blocks: 0,
      block_swap_debug: false,
    });
    const runSwap = add('WanVideoBlockSwap', {
      blocks_to_swap: 20,
      offload_img_emb: false,
      offload_txt_emb: false,
      use_non_blocking: false,
      vace_blocks_to_swap: 1,
      prefetch_blocks: 0,
      block_swap_debug: false,
    });
    const loadWan = file => add('WanVideoModelLoader', {
      model: file,
      base_precision: 'fp16',
      quantization: 'fp8_e4m3fn_scaled',
      load_device: 'offload_device',
      attention_mode: 'sageattn',
      rms_norm_function: 'default',
      block_swap_args: loaderSwap,
    });
    const highBase = add('WanVideoSetBlockSwap', {
      model: loadWan('Wan/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors'),
      block_swap_args: runSwap,
    });
    const lowBase = add('WanVideoSetBlockSwap', {
      model: loadWan('Wan/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors'),
      block_swap_args: runSwap,
    });
    const highLora = add('WanVideoLoraSelect', {
      lora: 'Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank128_bf16.safetensors',
      strength: 3,
      low_mem_load: false,
      merge_loras: false,
    });
    const lowLora = add('WanVideoLoraSelect', {
      lora: 'Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank128_bf16.safetensors',
      strength: 1,
      low_mem_load: false,
      merge_loras: false,
    });
    const highModel = add('WanVideoSetLoRAs', { model: highBase, lora: highLora });
    const lowModel = add('WanVideoSetLoRAs', { model: lowBase, lora: lowLora });
    const wanVae = add('WanVideoVAELoader', {
      model_name: 'wan_2.1_vae.safetensors',
      precision: 'bf16',
      use_cpu_cache: false,
      verbose: false,
    });
    const t5 = add('LoadWanVideoT5TextEncoder', {
      model_name: 'umt5-xxl-enc-fp8_e4m3fn.safetensors',
      precision: 'bf16',
      load_device: 'offload_device',
      quantization: 'fp8_e4m3fn',
    });
    const textEmbeds = add('WanVideoTextEncode', {
      positive_prompt: prompt,
      negative_prompt: negativePrompt || DEFAULT_WAN_NEGATIVE,
      force_offload: true,
      use_disk_cache: false,
      device: 'gpu',
      t5,
    });
    const imageEmbeds = add('WanVideoImageToVideoEncode', {
      width: encodeWidth,
      height: encodeHeight,
      num_frames: numFrames,
      noise_aug_strength: 0,
      start_latent_strength: 1,
      end_latent_strength: 1,
      force_offload: true,
      fun_or_fl2v_model: false,
      tiled_vae: false,
      augment_empty_frames: 0,
      vae: wanVae,
      start_image: scaled,
    });
    const cfgSchedule = add('CreateCFGScheduleFloatList', {
      steps: totalSteps,
      cfg_scale_start: 2,
      cfg_scale_end: 2,
      interpolation: 'linear',
      start_percent: 0,
      end_percent: 0.01,
    });
    const stage1 = add('WanVideoSampler', {
      steps: totalSteps,
      cfg: cfgSchedule,
      shift: recipe.shift ?? 8,
      seed,
      force_offload: true,
      scheduler: recipe.scheduler || 'unipc',
      riflex_freq_index: 0,
      denoise_strength: 1,
      batched_cfg: false,
      rope_function: 'comfy',
      start_step: 0,
      end_step: half,
      add_noise_to_samples: false,
      model: highModel,
      image_embeds: imageEmbeds,
      text_embeds: textEmbeds,
    });
    const stage2 = add('WanVideoSampler', {
      steps: totalSteps,
      cfg: 1,
      shift: recipe.shift ?? 8,
      seed: (seed + 1) >>> 0,
      force_offload: true,
      scheduler: recipe.scheduler || 'unipc',
      riflex_freq_index: 0,
      denoise_strength: 1,
      batched_cfg: false,
      rope_function: 'comfy',
      start_step: half,
      end_step: -1,
      add_noise_to_samples: false,
      model: lowModel,
      image_embeds: imageEmbeds,
      text_embeds: textEmbeds,
      samples: stage1,
    });
    const decoded = add('WanVideoDecode', {
      enable_vae_tiling: true,
      tile_x: 272,
      tile_y: 272,
      tile_stride_x: 144,
      tile_stride_y: 128,
      normalization: 'default',
      vae: wanVae,
      samples: stage2,
    });
    const imageList = add('easy imageBatchToImageList', { image: decoded });
    const imageBatch = add('ImageListToImageBatch', { images: imageList });
    add('VHS_VideoCombine', {
      frame_rate: fps,
      loop_count: 0,
      filename_prefix: 'prismgate/wan22-i2v',
      format: 'video/h264-mp4',
      pix_fmt: 'yuv420p',
      crf: 19,
      save_metadata: false,
      trim_to_audio: false,
      pingpong: false,
      save_output: true,
      images: imageBatch,
    });
  } else {
    throw invalid('未知的 AutoDL 模型。');
  }
  return graph;
}

export const referenceNode = H3_REFERENCE;
