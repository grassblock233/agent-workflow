# Agent Note: 中转站与自定义模型 ID

Status: implemented

## Problem

项目原先只认官方 DeepSeek：端点默认 `https://api.deepseek.com/chat/completions`，请求体的 `model` 直接写死为 `deepseek-flash`。接入中转站时两处都可能不同——路径常见 `/v1/chat/completions`，模型 ID 由中转站自己命名（例如 `deepseek-v4.1-flash`）。地址还能用 `DEEPSEEK_BASE_URL` 覆盖，模型 ID 却只能改源码，换供应商就得重新改代码。

## Decision

[服务入口](../../../../src/server/index.ts)用 `DEEPSEEK_MODEL` 决定请求体的 `model` 字段，未设置或全是空白时回落 `deepseek-flash`。`DEEPSEEK_BASE_URL` 继续按完整 URL 原样请求，宿主不补 `/v1`，也不补 `/chat/completions`；写错路径的失败表现是 HTTP 404。两者都只在启动时从进程环境读取（`.env` 由 `loadConfig()` 载入），改动后必须重启服务。

中转站必须提供 SSE 流式响应、`response_format: {"type":"json_object"}` 和 `tools`/`tool_calls`。宿主按 `finish_reason` 区分 `stop` 与 `tool_calls`，缺少结束标记或长度截断都不会被当作正常结果。

## Alternatives considered

- 直接把源码里的 `deepseek-flash` 换成该中转站的模型 ID：改动最小，但把一家供应商的命名固化进源码，换站要再改代码，默认值也偏离官方 API。
- 把模型 ID 做成前端或每次运行的设置：能按运行挑模型，但计划里的 `model` 字段、已落库计划和比较视图都要跟着迁移，超出修 404 的范围，也把运维配置挪进了业务设置。

## Testing

真实中转站按客户端请求形态返回 `finish_reason: stop` 或 `tool_calls`，两种流都以 `[DONE]` 结束；该行为由维护者用自己的 `.env` 验收。`npx tsc --noEmit` 与 `npm test` 覆盖配置解析、模型适配和 JSON 模式，默认套件不包含真实中转站端到端用例。

## Consequences

换地址或换模型只改 `.env`，不用重编。代价是模型 ID 不再受类型约束，写错要等首个请求返回 404/400 才暴露，因此 `.env.example` 必须写明"完整 URL"与"模型 ID 由供应商决定"。默认值仍是官方 `deepseek-flash`，官方部署行为不变。旧 PM/编排路径已移除，`DEEPSEEK_MODEL` 只影响当前分析/执行适配器。
