# AutoDL 云算力

连接你在 **AutoDL** 租用的云端 GPU 实例，在 PrismGate 中直接调用 **FLUX.1-dev / FLUX.1-schnell**、**SDXL Turbo** 生图与 **MiniMax-H3 量化版**、**Wan2.1**、**LTX-Video** 生视频模型。

## 快速开始

1. 在 [AutoDL 控制台](https://www.autodl.com/) 租用并启动 GPU 实例（推荐 RTX 3090 / RTX 4090 / L40S / A100）。
2. 在实例内部部署兼容 OpenAI 协议的生图 / 生视频服务（或为 ComfyUI 挂载 OpenAI 兼容网关），确保暴露以下接口：
   - 图像生成：`POST /v1/images/generations`
   - 视频生成：`POST /v1/videos/generations`
3. 通过 AutoDL 自定义服务代理获取 HTTPS 地址（例如 `https://u12345-xxxx.westc.seetacloud.com:8443` 或带 `/v1` 后缀的地址）。
4. 在 PrismGate 打开本插件 → **「登录账号」→「配置 API Key 账号」**，填入账号名称、实例服务地址与 API Key。
5. 启用账号后即可在「模型能力」或本地 `/v1` 路由中直接调用以下模型。

## 支持模型

| 模型 ID | 类型 | 说明 | 推荐显卡 | 默认超时 |
| --- | --- | --- | --- | --- |
| `flux-dev` | 图像生成 | FLUX.1-dev 高质量文生图 | RTX 4090 | 180s |
| `flux-schnell` | 图像生成 | FLUX.1-schnell 极速文生图 | RTX 3090 / 4090 | 90s |
| `sdxl-turbo` | 图像生成 | SDXL Turbo 快速出图 | RTX 3090 | 90s |
| `minimax-h3-quant` | 视频生成 | MiniMax-H3 量化可部署版（INT8 / FP8 / GGUF，单卡 24G~48G 显存可跑） | RTX 4090 / L40S / A100 | 480s |
| `wan2.1-t2v` | 视频生成 | Wan2.1 文生视频 | RTX 4090 / A100 | 300s |
| `ltx-video` | 视频生成 | LTX-Video 轻量生视频 | RTX 3090 / 4090 | 240s |

## AutoDL 实例快速部署检查清单

在 PrismGate 中发起生图或生视频请求前，建议逐项确认以下条件：

- [ ] AutoDL 实例状态为「运行中」，剩余显存满足目标模型要求（FLUX.1-dev / MiniMax-H3 量化版建议 ≥ 24GB 显存）；
- [ ] 实例内 OpenAI 兼容网关已监听 `6006` 或自定义服务端口，并通过 `*.seetacloud.com` 代理地址暴露 HTTPS 访问；
- [ ] 网关已正常路由 `POST /v1/images/generations` 与 `POST /v1/videos/generations`，并启用了正确的 Bearer API Key 鉴权；
- [ ] 已在 PrismGate「登录账号」中填入完整实例地址与 API Key，且该账号处于启用状态；
- [ ] 创作结束后记得在 AutoDL 控制台及时关机释放算力，避免产生额外开机费用。

## 故障排查

- **无法连接实例**：请确认 AutoDL 实例处于「运行中」状态，代理端口已正确映射，且实例内的推理服务已监听对应端口。
- **HTTP 401 / 403**：请核对 PrismGate 中填写的 API Key 是否与服务端环境变量一致。
- **HTTP 404**：说明服务未提供 `/v1/images/generations` 或 `/v1/videos/generations` 路由，请检查网关地址是否多写或少写路径前缀。
- **HTTP 502 / 503 / 504**：AutoDL 代理网关可达，但实例内模型服务未启动、显存溢出或推理超时，请登录实例终端查看服务日志。
