# AutoDL · 全自动云端 GPU 算力与多模态创作引擎

PrismGate 社区插件 v2.1.0，协议版本 1。插件只使用 Node 内置模块，无需安装 npm 依赖。支持 AutoDL Pro、企业弹性部署和自有 OpenAI 兼容推理服务。

## 首次使用

从 v2.0.1 起，插件仅使用 API 密钥（`api-key`）登录，已移除「一键网页登录」。已有 API 账号可继续使用，历史网页会话不参与调度。

1. 在 [AutoDL 控制台](https://www.autodl.com/) 的「账号 → 设置 → 开发者 Token」中复制 Token。已有 Token 可跳过此步。
2. 添加 API 账号，保留默认地址 `https://api.autodl.com`，填写开发者 Token。个人或企业实名认证后即可调度已有 Pro 实例。刷新权益可查看人民币余额、代金券、累计消费，以及在线和已关机实例的 GPU、8 位短 UUID 和时价。时价以控制台为准。
3. 选择配方并发送提示词。查看模型和刷新权益不会开机。**测试模型会真实执行，可能开始计费**。选择「仅复用开机实例」可避免触发新的开机计费。首次使用请预先准备适用镜像。共享账号可将账户摘要中的唯一短 UUID 或完整 UUID 填入 `instanceUuid`。
4. 已有推理端点可在 API 账号中直接填写服务根地址或含 `/v1` 的地址，使用该服务自己的密钥。直连跳过 AutoDL 钱包与开关机。请勿把开发者 Token 填到自定义地址账号中。

## 配方

| 模型 ID | 输出 | 优先 GPU | 最低显存参考 | 任务时限 |
| --- | --- | --- | --- | --- |
| flux-dev | 图片 | RTX 4090 | 24 GB | 240 秒 |
| flux-schnell | 图片 | RTX 3090 / 4090 | 24 GB | 120 秒 |
| sdxl-turbo | 图片 | RTX 3090 | 8 GB | 120 秒 |
| wan2.1-t2v | 视频 | RTX 4090 / A100 | 12 GB | 480 秒 |
| ltx-video | 视频 | RTX 3090 / 4090 | 16 GB | 300 秒 |
| minimax-h3-quant | 数字人口播、视频 | RTX 4090 / L40S / A100 | 24 GB | 600 秒 |

配方由 [recipes.json](./recipes.json) 定义。显存需求随量化、分辨率、帧数和 CPU 卸载变化。列表缺少显存时按 GPU 型号筛选。MiniMax-H3 需要自备支持 INT8 或 GGUF 的服务或镜像。

## 调度配置

支持向 provider 下发插件配置的 PrismGate 版本可在插件详情页直接编辑以下设置。当前主仓版本的详情页可保存设置，但 provider 尚未收到这些设置。自定义宿主可通过 `ctx.getConfig()` 或插件作用域的 `plugin-config/autodl` 键下发配置。

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| 执行模式 `executionMode` | `auto` | `reuse-only` 仅复用运行中的匹配 Pro 实例。维护既有租约时仍可关机。 `auto` 优先复用，其次唤醒，最后按配置建机。 `http-direct` 只使用账号的独立推理服务地址。 |
| 绑定 Pro 实例 `instanceUuid` | 留空 | 可填完整 UUID 或唯一的 8 位短 UUID。留空时按 GPU 型号和显存匹配。 |
| 空闲关机 `idleAutoStopSec` | 300 秒 | 允许 0–86400。设为 0 时任务完成后立即关停插件启动的实例。 |
| 余额安全水位 `minBalance` | ¥1 | 现金余额低于此值时拒绝唤醒或建机，代金券不计入。 |
| 自动新建 `autoCreate` | 关闭 | 智能调度无匹配实例时允许新建 Pro 实例。 |
| GPU 规格 `gpuSpecUuid` | 留空 | 新建实例使用的 GPU 规格 ID，例如 `v-48g` 或 `4090D`。 |
| 建机镜像 `imageUuid` | 留空 | 新建实例使用的镜像 UUID。 |
| 推理协议 `transport` | `ssh` | 可选 `ssh` 或 `http`。 |
| 量化格式 `quantization` | `GGUF` | MiniMax-H3 可选 `GGUF` 或 `INT8`。 |
| 镜像地址 `hfMirror` | `https://hf-mirror.com` | 用于 SSH 远端 Python 下载模型。只接受 HTTPS 域名，留空使用 `https://huggingface.co`。 |
| 仅使用私钥 `keyOnly` | 关闭 | 开启后只进行非交互式公钥认证。 |

### 旧版配置和高级选项

继续读取插件隔离存储键 `autodl-config`，覆盖顺序为全局、`recipes[模型 ID]`、`accounts[账号 ID]`、该账号下的 `recipes[模型 ID]`，最后应用标准配置。创建参数仅取自插件本地配置。

- 老配置省略 `autoCreate` 时，仍可通过同时提供镜像和 GPU 规格授权建机。显式设为 `false` 后关闭建机。绑定实例后仅使用绑定目标。
- 可选参数包括 `dataCenterList`、`instanceName`、`reqGpuAmount`（1–4）、`expandSystemDiskByGb`、`cudaVFrom` 和 `startCommand`。最后一项作为平台原生开机命令原样提交，只能使用你信任的管理员配置。内置推理默认用单卡。
- 仅限已完成企业认证的账号，可在智能调度模式中显式设置 `deployment.enabled: true`、`deployment.name` 和 `deployment.container_template`。模板字段遵循[弹性部署 API](https://www.autodl.com/docs/esd_api_doc/)。该模式独立创建单容器部署，轮询容器，最后停止部署，不删除部署。请为模板配置对应的推理服务和费用上限。

## 推理环境

**直连服务**使用 HTTPS 或本机回环 HTTP，向 `/v1/images/generations` 或 `/v1/videos/generations` 发送同步请求。支持 URL 或 `b64_json` 结果。返回任务 ID 的异步服务需要自行提供同步封装。原始 ComfyUI 工作流需经兼容网关接入。视频请求可以携带 `image`、`audio`、`duration`、`size`、`aspect_ratio`，具体能力由服务决定。

**托管实例**默认通过 SSH 推理。选择 HTTP 后优先使用实例的自定义服务 URL，其次使用平台分配的 6006 域名。请确认该地址上的服务已启动，鉴权使用单独的 `inferenceKey`。旧配置省略 `transport` 时继续优先使用明确的自定义服务 URL。

- 本机需要支持 `SSH_ASKPASS_REQUIRE` 的 OpenSSH。首次连接接受新主机指纹，变更时拒绝连接。默认尝试密钥和平台返回的临时登录密码，`keyOnly: true` 仅用密钥。独立 Node 助手通过环境接收 SSH 密码，密码不进入参数、文件或账号信息。
- SSH 或 Python 失败时，插件从最后 8 KiB 的错误输出提取已知根因，并将摘要返回给调用方和写入标准错误流。标准错误流是否出现在插件诊断页由宿主决定。
- 云端镜像需要可直接调用的 `python3`、兼容 CUDA 的 PyTorch、Diffusers、Transformers、Accelerate、SentencePiece、Pillow、imageio 和视频编码支持。应预先完成受限模型的许可和镜像内鉴权。首次下载可能超时，推荐预热。权重缓存在 `/root/autodl-tmp/prismgate-cache`，能否跨关机保留取决于该实例的存储配置。
- 内置 Python 每次输出一张 PNG 或一段 MP4。Wan 和 LTX 走文生视频。H3 镜像需提供 `prismgate_h3.generate(payload, cache_dir=..., quantization=...)`，接收提示词与可选参考图、音频，返回 MP4 字节。配置 `quantization` 可选 `GGUF`（默认）或 `INT8`。插件不附带模型权重或第三方 H3 运行时。
- 受宿主响应帧大小限制，内联媒体总量限制为 30 MiB，较大结果请改用 URL 输出。

## 关机与故障处理

同一插件进程内，同一凭据的任务串行执行。每次成功后重新计算空闲时间，默认 300 秒，设为 0 立即关机。超时、取消、推理异常、停用插件或移除账号时，主动关停插件唤醒或创建的资源。对原本在线的机器不发关机请求。关机保留实例，磁盘或存储仍可能收费。

插件通过单独的 Node 子进程接收托管租约，父进程失联时尝试关机。宿主提前回收插件会缩短热机保留时间。在本次核对的 PrismGate 版本中，空闲回收时间为 120 秒，普通 RPC 时限为 175 秒，长配方可能在自身时限前被宿主中断。插件会在下一次调度时依据实例 ID 和开机时间核对遗留租约。

**断电、断网、权限失效、平台未返回资源 ID，或宿主同时强杀全部进程时，无法保证自动关机。** 出现异常请立即打开控制台核对实例及弹性部署状态，避免重复提交。建议同时设置平台侧费用提醒与定时关机。

接口依据见 [Pro 实例 API](https://www.autodl.com/docs/instance_pro_api/) 和 [钱包 API](https://www.autodl.com/docs/common_api/)。
