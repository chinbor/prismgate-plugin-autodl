# AutoDL · 全自动云端 GPU 算力与多模态创作引擎

PrismGate 社区插件 v2.0.1，协议版本 1。插件只使用 Node 内置模块，无需安装 npm 依赖。支持 AutoDL Pro、企业弹性部署和自有 OpenAI 兼容推理服务。

## 首次使用

从 v2.0.1 起，插件仅使用 API 密钥（`api-key`）登录，已移除「一键网页登录」。已有 API 账号可继续使用，历史网页会话不参与调度。

1. 在 [AutoDL 控制台](https://www.autodl.com/) 的「账号 → 设置 → 开发者 Token」中复制 Token。已有 Token 可跳过此步。
2. 添加 API 账号，保留默认地址 `https://api.autodl.com`，填写开发者 Token。个人或企业实名认证后即可调度已有 Pro 实例。刷新权益可查看人民币余额、代金券、累计消费、运行实例数量和现有实例的 GPU 型号。列表不代表全平台实时库存。
3. 选择配方并发送提示词。查看模型和刷新权益不会开机。**测试模型会真实执行，可能开始计费**。默认优先复用匹配的在线机器，其次唤醒匹配的关机实例。请预先准备适用镜像，共享账号建议用 `instanceUuid` 限定目标。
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

高级选项来自插件隔离存储键 `autodl-config`。可由使用 PrismGate SDK 的宿主通过 `ctx.store.save('autodl-config', config)` 写入。以下示例默认禁止新建，填写真实的私有镜像 UUID 和 GPU 规格后，按需将 `autoCreate` 改为 `true`。

```json
{
  "autoCreate": false,
  "idleAutoStopSec": 300,
  "minBalance": 1,
  "reqGpuAmount": 1,
  "cudaVFrom": 118,
  "recipes": {
    "flux-dev": {
      "imageUuid": "",
      "gpuSpecUuid": "",
      "dataCenterList": []
    }
  }
}
```

- 配置优先级从低到高为全局、`recipes[模型 ID]`、`accounts[账号 ID]`、该账号下的 `recipes[模型 ID]`。创建参数仅取自本地配置，推理请求无法开启自动创建。
- `autoCreate: false` 强制禁止新建 Pro 实例。省略时，同时提供 `imageUuid` 和 `gpuSpecUuid` 即表示授权自动创建。显式开启也必须具备有效的镜像和规格。配方的 `defaultImageUuid` 默认留空，避免用未经验证的镜像开机。实例绑定 `instanceUuid` 禁止回退到其他机器或新建。
- 可选参数包括 `dataCenterList`、`instanceName`、`reqGpuAmount`（1–4）、`expandSystemDiskByGb`、`cudaVFrom` 和 `startCommand`。最后一项作为平台原生开机命令原样提交，只能使用你信任的管理员配置。内置推理默认用单卡。
- 自动新建前检查现金余额，默认低于 ¥1.00 拒绝创建。代金券不计入安全水位。余额检查不限制已有实例的唤醒，也不能充当消费上限。
- 仅限已完成企业认证的账号，可显式设置 `deployment.enabled: true`、`deployment.name` 和 `deployment.container_template`。模板字段遵循[弹性部署 API](https://www.autodl.com/docs/esd_api_doc/)。该模式独立创建单容器部署，轮询容器，最后停止部署，不删除部署。请为模板配置对应的推理服务和费用上限。

## 推理环境

**直连服务**使用 HTTPS 或本机回环 HTTP，向 `/v1/images/generations` 或 `/v1/videos/generations` 发送同步请求。支持 URL 或 `b64_json` 结果。返回任务 ID 的异步服务需要自行提供同步封装。原始 ComfyUI 工作流需经兼容网关接入。视频请求可以携带 `image`、`audio`、`duration`、`size`、`aspect_ratio`，具体能力由服务决定。

**托管实例**有明确的自定义服务 URL 时优先走 HTTP。Pro 详情中平台自动分配的 6006 域名不表示服务已启动，配置 `transport: "http"` 才会选用该域名。鉴权使用单独的 `inferenceKey`。其余场景默认使用 SSH，亦可指定 `transport: "ssh"`。

- 本机需要支持 `SSH_ASKPASS_REQUIRE` 的 OpenSSH。首次连接接受新主机指纹，变更时拒绝连接。默认尝试密钥和平台返回的临时登录密码，`keyOnly: true` 仅用密钥。独立 Node 助手通过环境接收 SSH 密码，密码不进入参数、文件或账号信息。
- 云端镜像需要可直接调用的 `python3`、兼容 CUDA 的 PyTorch、Diffusers、Transformers、Accelerate、SentencePiece、Pillow、imageio 和视频编码支持。应预先完成受限模型的许可和镜像内鉴权。首次下载可能超时，推荐预热。权重缓存在 `/root/autodl-tmp/prismgate-cache`，能否跨关机保留取决于该实例的存储配置。
- 内置 Python 每次输出一张 PNG 或一段 MP4。Wan 和 LTX 走文生视频。H3 镜像需提供 `prismgate_h3.generate(payload, cache_dir=..., quantization=...)`，接收提示词与可选参考图、音频，返回 MP4 字节。配置 `quantization` 可选 `GGUF`（默认）或 `INT8`。插件不附带模型权重或第三方 H3 运行时。
- 受宿主响应帧大小限制，内联媒体总量限制为 30 MiB，较大结果请改用 URL 输出。

## 关机与故障处理

同一插件进程内，同一凭据的任务串行执行。每次成功后重新计算空闲时间，默认 300 秒，设为 0 立即关机。超时、取消、推理异常、停用插件或移除账号时，主动关停插件唤醒或创建的资源。对原本在线的机器不发关机请求。关机保留实例，磁盘或存储仍可能收费。

插件通过单独的 Node 子进程接收托管租约，父进程失联时尝试关机。宿主提前回收插件会缩短热机保留时间。在本次核对的 PrismGate 版本中，空闲回收时间为 120 秒，普通 RPC 时限为 175 秒，长配方可能在自身时限前被宿主中断。插件会在下一次调度时依据实例 ID 和开机时间核对遗留租约。

**断电、断网、权限失效、平台未返回资源 ID，或宿主同时强杀全部进程时，无法保证自动关机。** 出现异常请立即打开控制台核对实例及弹性部署状态，避免重复提交。建议同时设置平台侧费用提醒与定时关机。

接口依据见 [Pro 实例 API](https://www.autodl.com/docs/instance_pro_api/) 和 [钱包 API](https://www.autodl.com/docs/common_api/)。
