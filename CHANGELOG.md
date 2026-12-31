# 更新日志

## [1.0.2] - 2026-12-31
- 新增 `minimax-h3-quant`（MiniMax-H3 量化可部署版，支持 INT8 / FP8 / GGUF 单卡 RTX 4090 / L40S / A100 生视频部署）
- 重新设计 AutoDL 云算力科技蓝矢量 Logo（`icon.svg`）
- 为全部 6 个生图/生视频模型补齐 `samplePrompt` 试运行示例提示词

## [1.0.1] - 2026-12-31
- 新增 `flux-schnell` 极速生图模型配方
- 优化 AutoDL 实例连接超时诊断提示

## [1.0.0] - 2026-12-31

### 新增
- 初始发布 AutoDL 云算力社区代码插件（`protocolVersion: 1`，零外部 npm 依赖）。
- 支持通过 `baseUrl` + `apiKey` 配置 AutoDL 实例端点（兼容 `*.seetacloud.com`、`*.autodl.com`、`*.autodl.pro` 及本机调试地址）。
- 内置 4 个生图 / 生视频模型：`flux-dev`、`sdxl-turbo`、`wan2.1-t2v`、`ltx-video`。
- 自动适配图片 URL / `b64_json` dataUrl 与视频 URL 返回格式，并为网络不可达、实例未启动、401/403/404/5xx 及超时提供清晰的中文诊断信息。
