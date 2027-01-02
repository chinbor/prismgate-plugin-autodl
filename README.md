# AutoDL · PrismGate 社区插件

v3.1.0，协议版本 1，最低宿主版本 `3.0.0-beta.2`。通过 AutoDL.art 应用实例 API 与**内置运行模板（`templates.json`）**按需调度 RTX 5090 实例：登录完全 0 费用，首次调用时按模板自动复用或建机、执行幂等环境初始化与 ComfyUI `/object_info` 真实模型能力发现，经 SSH 转发（端口 6006）完成图像编辑与异步视频生成。插件仅依赖 Node 内置模块，与 PrismGate 宿主零耦合。

## 首次使用（登录 0 费用）

1. 在 [AutoDL 控制台](https://www.autodl.com/) 的「账号 → 设置 → 开发者 Token」获取 Token。
2. 在插件中添加账号，只需填写：
   - **账号昵称**（如 `cathy`、`主力 5090 号`）
   - **开发者 Token**
   - **算力与工作流模板**（下拉选择，默认 `RTX 5090 短剧四合一（H3 / Qwen / Wan2.2）`）
   - **已有实例 ID（可选）**：留空则由插件自动复用匹配实例或首次调用时按模板建机；填完整 UUID 或 8 位短 ID 则固定绑定该实例。
3. **登录阶段严格只读（¥0 费用）**：只验证 Token 有效性并记录模板/实例线索，不建机、不开机、不产生磁盘存储费。
4. **首次真正调用生成时按需初始化**：
   - 若账号下已有匹配该模板的实例，直接唤醒复用；
   - 若无匹配实例，按 `templates.json` 三级策略自动建机：
     1. **自有社区应用镜像优先（`image.applicationUuid`）**：发布自有社区镜像后，只需把应用 UUID 填入 `templates.json` 这一行，插件自动切换为按自有应用建机并**自动跳过增量安装脚本**（`skipWhenOwnedApplication: true`），无需改动任何业务代码；
     2. **账号私有镜像快通道（`image.privateImageUuid`）**：若当前账号持有 `finished` 状态的对应私有镜像，优先尝试按私有镜像建机；如 `.art` 接口不支持私有镜像参数，自动平滑降级到公开底座；
     3. **公开应用底座 + 幂等增量初始化（`image.fallbackApplicationUuid`）**：尚未发布自有应用镜像时，自动使用公开底座 `spcwDDc6XW`（RTX 5090 `5090-p`）建机，通过 SSH 跑内置幂等增量脚本（补齐 ComfyUI 0.50 `is_directml_enabled` 兼容、初始化工作流目录与拉起 6006 服务），随后在同一次开机里完成 `/object_info` 真实模型能力发现并直接执行第一条任务。
5. 仅对插件自己唤醒或新建的实例执行空闲自动关机（默认 300 秒）与断线守护；用户原本手动保持开机的实例复用后不会误关。

## 模型（模板 `short-drama-5090`）

每个账号只暴露所选模板对应的模型；首次开机完成 ComfyUI `/object_info` 探测后，自动收敛为该实例真正满足必需节点的可用模型集合：

| 模型 ID | 分类 | 任务 | 5090 生产默认参数 | 输出格式 | 许可证 |
| --- | --- | --- | --- | --- | --- |
| `minimax-h3` | `video` | 图生视频（短剧/漫剧） | FL2VA pruned INT8 convrot + Qwen3VL NVFP4，无 Turbo LoRA，`res_multistep` / `simple` / 25 步，H3SigmaRefiner（+2 步，sigma 0.65→0，cosine），5 秒，864×480，24 fps | MP4（含 AAC 音轨） | MiniMax-H3-Community（受限区域 US/EU/UK/KR） |
| `minimax-h3-ref2va` | `video` | 图+音频口型同步 | Ref2VA pruned INT8 convrot + Qwen3VL INT8 + 4-step Turbo LoRA（0.75）+ `DenoMiniMaxH3ReferenceToVideo`，`euler` / `beta` / 8 步，H3SigmaRefiner（+2 步，sigma 0.65→0，cosine），5 秒，768×1344，24 fps | MP4（合成原参考音轨） | MiniMax-H3-Community（受限区域 US/EU/UK/KR） |
| `qwen-image-edit` | `image` | 定妆 / 改图 / 分镜 | Qwen-Image-Edit 2511 fp8mixed + Lightning 4 步 LoRA（1.0）+ F2P LoRA（0.25）+ `CFGNorm`，`euler_ancestral` / `simple` / 4 步，CFG 1，默认保持比例最长边 1536 | PNG（data URL） | Apache-2.0 |
| `wan2.2-i2v` | `video` | Wan2.2 14B 图生视频 | WanVideoWrapper 高/低噪 14B fp8 双段采样（0→4 / 4→8）+ Lightx2v Distill LoRA（3.0 / 1.0），`unipc` / shift 8 / 8 步，5 秒（121 帧），24 fps，默认保持比例最长边 1024 | MP4（无音轨） | Apache-2.0 |

### 未来切换到自有应用镜像

只需在 `templates.json` 对应模板的 `image.applicationUuid` 填入你的社区应用 UUID：
- 新账号首次调用自动按自有应用建机并跳过增量安装脚本；
- 已有账号继续平滑复用原实例，无需重新登录。

## 权限声明与隔离边界

- **网络白名单**：`www.autodl.art`、`autodl.art`、`*.autodl.com`、`*.seetacloud.com`、`*.autodl.pro`
- **命令行权限**：`ssh`、`node`（用于经 OpenSSH 建立到实例 `127.0.0.1:6006` 的转发隧道、执行模板内置幂等初始化脚本及独立断线关机守护进程）
- **文件系统权限**：`plugin-data`（`browser: false`）
- **零宿主耦合**：不修改宿主专属逻辑，不读宿主数据库；账号 `meta`、配置与最小可恢复状态完全通过 `ctx.accounts`、`ctx.config`、`ctx.store` 读写，持久化任务状态不包含提示词、输入媒体或凭据。

## 调度、保活与故障转移

- 故障转移完全由 PrismGate 宿主编排，插件绝不自行切号。
- **仅在任务受理前**：余额低于安全水位（`AUTODL_LOW_BALANCE`）、GPU 无库存（`AUTODL_NO_STOCK`）、平台限流（`AUTODL_RATE_LIMITED`）或明确权限拒绝（`AUTODL_FORBIDDEN` / `AUTODL_CREATE_FORBIDDEN`）会通过宿主注入的 `failoverError` 返回 `retryable: true` 与 `cooldownScope: "account"`。
- **任务受理后或结果不明时**：轮询固定原账号与原实例；网络中断、超时、原实例已关机或提交结果未知时返回 `retryable: false`（结果不明标记 `state: "unknown"`），绝不重提、绝不换号。

## 配置

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| `idleAutoStopSec` | 300 秒 | 允许 0–86400。设为 0 时，任务完成后立即关停插件唤醒或新建的实例。 |
| `minBalance` | ¥1 | 现金余额低于此值时拒绝唤醒或建机。 |
