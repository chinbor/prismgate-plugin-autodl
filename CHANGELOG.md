# 更新日志

## [3.1.0] - 2027-01-02

- 引入声明式运行模板注册表 `templates.json`（首个默认模板 `short-drama-5090`），将机型规格、镜像来源策略、幂等增量初始化脚本与暴露模型收敛为模板配置。
- 登录表单改为通用 `accountPrompt`（隐藏冗余地址，仅填昵称、开发者 Token、运行模板下拉与可选已有实例 ID），且**登录阶段严格 0 费用只读**，不再在添加账号时提前建机或开机。
- 首次真正调用生成时按模板按需初始化，并内置三级镜像解析策略：
  1. 自有社区应用镜像（`image.applicationUuid`）优先——后续填入自有应用 UUID 后无需改代码即可自动切换并跳过增量脚本；
  2. 账号已持有的私有镜像快通道（若接口不支持自动平滑降级）；
  3. 公开社区应用底座（`spcwDDc6XW`）+ 内置幂等 SSH 增量初始化脚本（`provision.mjs`），任意新账号即刻可用。
- 新增 ComfyUI `/object_info` 真实模型能力发现与持久化缓存：开机时自动校验每个模板模型所需的全部 ComfyUI 节点，缺失节点时提前给出明确诊断，并在模型目录中按实测可用集合暴露模型。
- 保护用户原本手动保持开机的实例不被插件误关，仅对插件自己唤醒或新建的实例托管空闲关机与断线守护。

## [3.0.0] - 2027-01-02

- 改接 AutoDL.art 应用 API（`https://www.autodl.art`，`/api/v1/adl_dev/dev/instance/pro/*`），实例内 ComfyUI 改为端口 6006，最低宿主版本声明提升至 `3.0.0-beta.2`。
- 解决社区镜像发布前的可用性：在 `APPLICATION.uuid` 为空时，登录与执行优先复用当前账号已有的 RTX 5090 实例；无已有实例时支持检测并回退至私有镜像 `image-a8830fafba`（`short-drama-5090-v2`）；保留 `APPLICATION.uuid` 字段供社区发布通过后无痛切换。
- 彻底对齐 `short-drama-5090-h3-qwen-wan` 定稿的四条 5090 生产工作流与输出解析：
  - `minimax-h3`（`video`）：INT8，25 步，`res_multistep`/`simple`，H3SigmaRefiner（+2 步，0.65→0，cosine），5 秒，864×480，24 fps，含 VRAM/RAM 清理。
  - `minimax-h3-ref2va`（`video`）：`DenoMiniMaxH3ReferenceToVideo` + `ZealmanH3LoadImageToRefImages` + `VHS_LoadAudioUpload` + 4-step Turbo LoRA（0.75），`euler`/`beta`/8 步 + H3SigmaRefiner，5 秒，768×1344，24 fps，`VHS_VideoCombine` 合成原参考音频并优先下载 `-audio.mp4`。
  - `qwen-image-edit`（`image`）：Qwen-Image-Edit 2511 fp8mixed + Lightning 4 步 LoRA + F2P LoRA（0.25）+ `CFGNorm` + `TextEncodeQwenImageEditPlus`（`image1`），4 步，CFG 1，`euler_ancestral`/`simple`，默认按原图比例最长边 1536。
  - `wan2.2-i2v`（`video`）：`WanVideoWrapper` 高/低噪 14B fp8 双段采样（0→4 / 4→8）+ Lightx2v Distill LoRA（3.0/1.0），`unipc`/shift 8/8 步，5 秒（121 帧），24 fps，默认按原图比例最长边 1024，`VHS_VideoCombine` 输出 MP4。
- 补齐 PrismGate 3.0.0-beta.2 异步保活与重启恢复：首次 `202` 响应返回顶层 `keepAliveMs`（轮询不续租），持久化最小可恢复状态（不含凭据、提示词或媒体）；进程重启后自动刷新实例连接信息继续轮询，原实例已关机或提交结果不明时返回 `state: "unknown"` 与 `retryable: false`，严禁重提或换号。
- 配置面板仅保留 `idleAutoStopSec` 与 `minBalance`；故障转移仅在任务受理前对低余额、无库存、限流及明确权限拒绝返回宿主 `failoverError`。

## [2.4.1] - 2027-01-01

- 清单声明 `creditsDisplay`（余额 / ¥ / 元）与 `identityMissingHint: '未识别当前 AutoDL 账号'`。
- 自动建机权限不足时提示需完成个人实名认证并开通「容器实例 Pro」权限。

## [2.4.0] - 2027-01-01

- `endpoint()` 返回 `execution: 'plugin'`，同时保留 `mode: 'web'`，旧宿主仍可走插件执行。
- 账户信息返回 `creditsLabel: '余额'`、`creditsCurrency: '¥'` 与 `identityMissingHint: '未识别当前 AutoDL 账号'`。当前清单校验尚未接受对应新字段，因此先由运行时声明。
- 配置优先读取 `ctx.config.get()`，没有该方法时回落 `ctx.getConfig()` 与 `plugin-config/autodl`。
- 保留三个原子模型、`source: 'live'` 权限证据和常驻 ComfyUI 异步轮询。

## [2.3.1] - 2027-01-01

- 逐账号校验 AutoDL 钱包，三个原子模型仅对通过校验的账号提供 live 权限证据。
- 补齐 endpoint，桌面试运行和网关请求由插件执行，开发者 Token 留在插件内。
- 保留平台业务错误码与消息，自动建机权限不足时提示企业认证和个人账号手动开机方案。

## [2.3.0] - 2027-01-01

- 对外提供三个原子模型 ID。MiniMax H3 根据参考音频选择 8 步 Ref2VA 或 4 步 FL2VA，另提供 Qwen-Image-Edit 和 Wan2.2 I2V-A14B。MiniMax H3 默认 INT8 ConvRot，保留 GGUF 和 FP8。
- 复用常驻 ComfyUI，支持 SSH 转发和 HTTP 直连。每次提交前释放显存，按实例的 v3 AUTOGROW 元数据连接参考媒体。
- 视频任务返回 202 后在原账号与实例上轮询，完成后重新计算空闲关机时间。保留账号级故障转移和脱敏 SSH 诊断。

## [2.2.0] - 2027-01-01

- 接入 PrismGate 标准多账号池故障转移信号：余额低于 `minBalance`（`AUTODL_LOW_BALANCE`，冷却 5 分钟）、GPU 库存不足/售罄（`AUTODL_NO_STOCK`，冷却 2 分钟）及 API 限流（`AUTODL_RATE_LIMITED`，冷却 1 分钟）返回标准 `status: 429, retryable: true, cooldownScope: 'account'`，支持多 AutoDL 账号自动切换；已提交远程推理中断保持不可重试，防止重复计费。

## [2.1.0] - 2027-01-01

- 声明 11 项可视化配置，接入标准配置来源并保留旧版账号和配方覆盖。
- 新增仅复用开机实例和仅直连 HTTP 模式。智能调度唤醒或创建实例前检查现金余额。
- SSH 保留最近 8 KiB 错误输出，用脱敏根因提示缺失依赖、显存不足、权限、模型鉴权及连接错误。
- SSH 推理默认使用国内 Hugging Face 镜像。支持自定义 HTTPS 域名或留空使用官方源。
- 账户摘要增加在线和已关机实例的短 UUID、GPU 和时价，支持用唯一短 UUID 绑定实例。
- 加入配置兼容、调度安全、SSH 诊断、镜像注入和 Windows 特殊路径回归测试。

## [2.0.1] - 2026-12-31

- 改用纯 `api-key` 登录，移除「一键网页登录」和浏览器权限。保留控制台快捷链接，使用开发者 Token 即可查询余额和调度实例。
- 沿用已有 Token 和直连服务账号，保留历史网页记录但不再展示或使用。

## [2.0.0] - 2026-12-31

- 新增「全自动云端 GPU 算力与多模态创作引擎」。保留原有直连账号，默认地址启用开发者 OpenAPI 调度，网页会话独立用于控制台。
- 六个图像、视频和口播配方迁移至 recipes.json，增加显存、优选 GPU、超时、镜像覆盖和样例提示词。
- 支持查看余额、代金券和实例信息，优先复用热机、唤醒关机实例、按配置创建 Pro 实例，企业账号可显式选择弹性部署。
- 加入按凭据串行租约、现金余额水位、空闲关机、失败回滚、断线关机助手和遗留租约检查。原本在线的实例保持在线。
- 新增 SSH 推理、数据盘权重缓存和同步媒体回收。Node 零外部 npm 依赖，SSH 镜像依赖与 H3 适配接口见 README。

## [1.0.1] - 2026-12-31

- 文档：在 README 补充「AutoDL 实例快速部署检查清单」，方便在接入实例前逐项确认显存、端口代理、API 路由、鉴权配置与关机释费提醒；用于社区插件在线升级与回滚实测验收。

## [1.0.0] - 2026-12-31

- 初始正式发布：AutoDL 云算力社区插件（`chinbor/prismgate-plugin-autodl`），支持配置自有 AutoDL GPU 实例端点，内置 FLUX.1-dev、FLUX.1-schnell、SDXL Turbo、MiniMax-H3 量化版生视频、Wan2.1、LTX-Video 共 6 个模型与科技蓝矢量 Logo。
