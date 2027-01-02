# AutoDL · PrismGate 社区插件

v2.5.0，协议版本 1。通过 AutoDL Pro 或企业弹性部署调度 GPU，使用实例内常驻 ComfyUI 生成媒体。插件仅依赖 Node 内置模块。

## 首次使用

1. 在 [AutoDL 控制台](https://www.autodl.com/) 的「账号 → 设置 → 开发者 Token」获取 Token。添加账号时填写昵称和 Token；如已有 Pro 实例，可同时填写完整 UUID 或 8 位短 ID。账号绑定优先于全局实例设置。绑定实例已释放时会明确报错，不会自动新建机器。
2. 准备带 ComfyUI、所需节点和权重的 AutoDL 镜像。启动实例后让 ComfyUI 在后台监听 127.0.0.1:8188。默认通过 OpenSSH 转发。使用 HTTP 时，确保实例的自定义服务 URL 或 6006 域名代理到 ComfyUI。
3. 测试时可选「仅复用开机实例」并绑定一个 UUID。刷新权益可查看在线实例、短 UUID 与时价。**测试模型会真实执行，可能计费**。
4. 独立 ComfyUI 服务可用 API 账号直连。填写服务根地址与该服务自己的密钥，支持 HTTPS 或本机回环 HTTP。直连跳过 AutoDL 钱包和开关机。现有 OpenAI 兼容端点可继续使用同步图片接口。

## 模型

| 模型 ID | 任务 | 最低显存 / 内存 | 许可证 |
| --- | --- | --- | --- |
| minimax-h3 | 异步。只传图时走生产工作流 `01-minimax-h3-i2v`，默认 25 步，支持尾帧。参考图和音频走 `02-minimax-h3-ref2va-lipsync`，默认 8 步，单段最多 12 秒。 | 24 GB / 64 GB | MiniMax-H3-Community，受限区域为 US、EU、UK、KR |
| qwen-image-edit | 同步。加载 `03-qwen-image-edit-2511`，默认 4 步。 | 24 GB / 48 GB | Apache-2.0 |
| wan2.2-i2v-a14b | 异步。加载 `04-wan22-i2v`，默认 8 步，输出无声视频。 | 24 GB / 48 GB | Apache-2.0 |

配方默认对齐 RTX 5090 32 GB，并兼容 RTX 4090D、RTX 4090、RTX PRO 6000 与 H800。账号绑定的实例只要存在且 GPU 数量 ≥ 1 即可复用。AutoDL 返回内存和显存时，未绑定实例仍会按最低值筛选。部署前核对所用权重、LoRA 和自己的使用场景是否满足许可证条款。

### 请求字段

- 每个模型均需要 `prompt` 和参考图 `image`。图片也可通过 `image_url`、`first_frame` 或 `ref_image` 等字段传入。
- MiniMax H3 用 `audio`、`ref_audio` 或 `reference_audio` 传参考音频。没有音频时可用 `last_frame` 传尾帧。只在 MiniMax H3 中允许用 `steps` 覆盖默认步数。
- 原生 ComfyUI 支持实例中已上传的相对文件名，或单个文件不超过 12 MiB 的图片和音频 data URL。客户端持有远程媒体 URL 时可先转成 data URL 或上传到实例。请用专用 ComfyUI 实例隔离文件和队列。
- 可选 `size`（宽x高），视频可选 `duration`（秒，默认 5）。尺寸需对齐 32 像素（H3）、16 像素（Wan）或 8 像素（Qwen）。视频按模型的帧数网格向下对齐。
- 视频提交返回 `202`、`state: "processing"` 及 `remote`。使用原 `model`、`accountId` 和 `remote`，设置 `task: true` 轮询。托管实例任务使用 `<instanceUuid>:<prompt_id>`，直连任务使用 `direct:<prompt_id>`。完成后返回 MP4 data URL，图片返回 PNG data URL。媒体受宿主 RPC 大小限制，单文件上限为 22 MiB。

### ComfyUI 镜像

- 插件按 `workflows/` 中的 4 套生产 JSON 提交任务，镜像须包含对应节点和权重：MiniMax H3 I2V / Ref2VA、Qwen-Image-Edit 2511、Wan2.2 I2V，以及 VHS、Latent 预设等自定义节点。
- Qwen 和 Wan 所需权重、LoRA 与节点以这 4 套工作流为准。
- `hfMirror` 对应镜像准备时使用的 Hugging Face 端点。在启动常驻进程前设置 `HF_ENDPOINT`。请提前下载权重并检查实例的模型许可与鉴权。
- OpenSSH 必须支持 `SSH_ASKPASS_REQUIRE`。首次连接接受新主机指纹，指纹变化则拒绝。临时 SSH 密码只通过进程环境传递，日志只保留识别到的错误类型与排查提示。
- 每次提交前调用 `POST /free`，请求卸载上一轮模型和释放内存。插件复用 ComfyUI 进程和已下载的权重文件。下一轮仍可能需要把权重加载回 GPU。

模板和权重见 [MiniMax H3](https://docs.comfy.org/tutorials/video/minimax/minimax-h3)、[MiniMax H3 Turbo LoRA](https://huggingface.co/lightx2v/Minimax-h3-Turbo)、[Qwen-Image-Edit](https://docs.comfy.org/tutorials/image/qwen/qwen-image-edit) 和 [Wan2.2](https://docs.comfy.org/tutorials/video/wan/wan2_2)。

## 调度配置

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| `executionMode` | `auto` | 优先复用运行中实例，再唤醒，最后按配置新建。`reuse-only` 仅复用运行中实例。`http-direct` 使用独立服务。 |
| `instanceUuid` | 留空 | 可填完整 UUID 或唯一的 8 位短 UUID。账号上的绑定优先。 |
| `idleAutoStopSec` | 300 秒 | 允许 0–86400。设为 0 时，任务完成后立即关停插件启动的实例。 |
| `minBalance` | ¥1 | 余额低于此值时拒绝唤醒或建机，代金券不计入。 |
| `autoCreate` | 开启 | 智能调度无匹配实例时允许新建 Pro 实例。 |
| `gpuSpecUuid` | `5090-p` | 新建实例使用的 GPU 规格，默认 RTX 5090 32GB。 |
| `imageUuid` | 留空 | 新建实例使用的私有镜像 UUID。 |
| `transport` | `ssh` | 可选 `ssh` 或 `http`。 |
| `quantization` | `INT8` | MiniMax H3 可选 `INT8`（ConvRot）、`GGUF` 或 `FP8`。 |
| `hfMirror` | `https://hf-mirror.com` | 只接受 HTTPS 域名，留空表示官方源。 |
| `keyOnly` | 关闭 | 开启后仅用非交互式公钥认证。 |

读取旧版 `autodl-config` 时按全局、模型、账号、账号内模型、标准配置的顺序覆盖。账号 `meta.instanceUuid` 优先于上述实例绑定。未绑定且找不到匹配实例时，只要 `autoCreate !== false` 就会按所选规格建机。绑定实例后只使用所绑定的目标；实例不存在时返回 `AUTODL_BOUND_INSTANCE_NOT_FOUND`。HTTP 实例端点可通过旧版配置设置独立 `inferenceKey`。高级配置还支持 `dataCenterList`、`instanceName`、`reqGpuAmount`、`expandSystemDiskByGb`、`cudaVFrom`、`startCommand` 和企业账号的 `deployment`。接口见 [AutoDL Pro API](https://www.autodl.com/docs/instance_pro_api/) 和 [企业弹性部署 API](https://www.autodl.com/docs/esd_api_doc/)。

## 关机与故障转移

一个 AutoDL 凭据同一时间保留一个异步任务，轮询始终访问提交时的原实例。一旦得到结果或任务失败，空闲关机计时恢复。调用方停止轮询时，任务保活最多持续 600 秒，随后开始空闲关机计时。建议连续轮询，因为宿主回收插件进程会丢失进程内任务记录，断线保护会尝试关停托管实例。用户已启动的实例由用户管理。

提交前若遇到 AutoDL 余额不足、限流或 GPU 无库存，插件返回可切换账号的 `429`。ComfyUI 已受理或提交响应丢失后禁用切号重放。遇到断网、关机失败或强制退出时，请在 AutoDL 控制台核对计费状态。关机保留实例和磁盘，存储仍可能收费。
