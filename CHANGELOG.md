# 更新日志

## [2.5.0] - 2027-01-02

- 清单声明 `accountPrompt`：账号昵称、开发者 Token，以及可选的账号级 Pro 实例 ID。账号绑定优先于全局 `instanceUuid`。
- 账号显式绑定实例时，支持完整 UUID 或唯一 8 位短 ID；只要实例存在且 GPU 数量 ≥ 1 即复用，不再被 GPU 型号卡住。绑定实例已释放时返回 `AUTODL_BOUND_INSTANCE_NOT_FOUND`，不会自动新建机器。
- 未绑定实例时，优先复用匹配的开机实例，再唤醒关机实例；`autoCreate` 默认开启，无匹配实例时按 `5090-p` 建机。
- 配置页默认对齐 RTX 5090 32GB：`gpuSpecUuid` 改为官方 Pro 规格下拉，配方 `preferredGpus` 放宽到 5090 / 4090D / 4090 / PRO 6000 / H800。
- ComfyUI 改为加载 `short-drama-5090-h3-qwen-wan` 的 4 套生产工作流并注入动态参数。解析 `/history` 时继续兼容 `VHS_VideoCombine` 的 `gifs` MP4 输出。
- 读写账号时完整保留并透传 `account.meta`。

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
