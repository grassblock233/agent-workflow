# Agent Note: 中转站与自定义模型 ID

Status: implemented

## Problem

项目原先只认官方 DeepSeek：端点默认 `https://api.deepseek.com/chat/completions`，请求体的 `model` 直接写死为 `deepseek-flash`。接入中转站时两处都可能不同——路径常见 `/v1/chat/completions`，模型 ID 由中转站自己命名（例如 `deepseek-v4.1-flash`）。地址还能用 `DEEPSEEK_BASE_URL` 覆盖，模型 ID 却只能改源码，换供应商就得重新改代码。

## Decision

[服务入口](../../../../src/server/index.ts)用 `DEEPSEEK_MODEL` 决定请求体的 `model` 字段，未设置或全是空白时回落 `deepseek-flash`。`DEEPSEEK_BASE_URL` 继续按完整 URL 原样请求，宿主不补 `/v1`，也不补 `/chat/completions`；写错路径的失败表现是 HTTP 404。两者都只在启动时从进程环境读取（`.env` 由 `loadConfig()` 载入），改动后必须重启服务。

中转站必须提供 SSE 流式响应、`response_format: {"type":"json_object"}` 和 `tools`/`tool_calls`。宿主按 `finish_reason` 区分 `stop` 与 `tool_calls`，缺少结束标记或长度截断都不会被当作正常结果。

旧版 PM/编排路径（[model.ts](../../../../src/server/model.ts)、[engine.ts](../../../../src/server/engine.ts)）仍硬编码 `deepseek-flash`。该路径当前入口未挂载，本次未迁移，复活它时要一并接入 `DEEPSEEK_MODEL`。

## Alternatives considered

- 直接把源码里的 `deepseek-flash` 换成该中转站的模型 ID：改动最小，但把一家供应商的命名固化进源码，换站要再改代码，默认值也偏离官方 API。
- 把模型 ID 做成前端或每次运行的设置：能按运行挑模型，但计划里的 `model` 字段、已落库计划和比较视图都要跟着迁移，超出修 404 的范围，也把运维配置挪进了业务设置。

## Testing

用中转站真实端点按客户端的请求形态验证：JSON 模式返回 `finish_reason: stop`，带工具时返回 `tool_calls`，两种流都以 `[DONE]` 结束。`npx tsc --noEmit` 与 `npm test`（66 项）通过。没有覆盖真实中转站的端到端用例，真实运行仍由维护者用自己的 `.env` 检查。

## Consequences

换地址或换模型只改 `.env`，不用重编。代价是模型 ID 不再受类型约束，写错要等首个请求返回 404/400 才暴露，因此 `.env.example` 必须写明"完整 URL"与"模型 ID 由供应商决定"。默认值仍是官方 `deepseek-flash`，官方部署行为不变。
