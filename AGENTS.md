# AutoDL 插件开发规范（AI Agent 红线）

本目录是独立的 PrismGate 外部插件仓库（`id: autodl`，`protocolVersion: 1`）。所有 AI Agent（Codex、Claude Code、Gemini、Cursor、Copilot 等）在本仓库开发时必须遵守：

1. **严格黑盒与零宿主耦合**：只消费公开的 `protocolVersion: 1` 清单规范与宿主注入上下文（`ctx.store`、`ctx.config`、`ctx.accounts`、`failoverError` 等），禁止假设或修改本机相邻的 `PrismGate` 宿主源码。
2. **在现有通用原语内完成交互**：登录表单使用 `accountPrompt.extraFields`，全局配置用 `configSchema`，账号状态与余额展示用通用字段与 `note`，复杂运维流程优先用动态面板或模板配置，不倒逼宿主改代码。
3. **计费与安全边界**：严禁未经用户确认开机、建机或销毁真实云端实例；严禁将 Token、SSH 密码或输入媒体写入持久化任务状态、日志或测试；改动后须通过离线 `npm test` 与 `plugin:check --strict --security`。
