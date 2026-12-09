# DeepSeek API 接入参考

本文说明后端如何配置并调用 DeepSeek Chat Completions API，以及适配器如何处理流式响应与错误；不涵盖 DeepSeek 服务的账号开通或控制台操作。后端整体架构见[后端设计](backend-design.md)，配置模板见[`.env.example`](../../.env.example)。

## 1. 配置与装配

服务启动时由 [`config.ts`](../../src/server/config.ts) 从项目根目录加载 `.env`；已经设置的进程环境变量优先。[`index.ts`](../../src/server/index.ts) 在后端创建 DeepSeek 客户端并注入应用服务，浏览器不接触 API 密钥。

| 环境变量 | 用途 | 默认值 |
|---|---|---|
| `DEEPSEEK_API_KEY` | 后端请求鉴权密钥；缺失时模型调用失败 | 无，必填 |
| `DEEPSEEK_BASE_URL` | 完整的 Chat Completions 请求地址；不会自动追加路径 | `https://api.deepseek.com/chat/completions` |
| `DEEPSEEK_MODEL` | 请求中的模型 ID，可用于兼容中继或私有部署 | `deepseek-flash` |
| `MODEL_MAX_TOKENS` | 输出 token 上限；显式值必须是 1–393,216 的整数 | 需求分析和执行交付为 32,768；其他调用沿用各自默认值 |
| `MODEL_TIMEOUT_MS` | 后端请求超时时间 | 300000 毫秒 |

## 2. 请求格式

[`createDeepSeekClient`](../../src/server/infrastructure/deepseek.ts) 使用 `fetch` 向配置的完整地址发送 `POST` 请求，以 `Authorization: Bearer <密钥>` 和 `Content-Type: application/json` 传递鉴权与 JSON 请求体。请求始终启用流式传输，并包含配置的模型 ID 与对话 `messages`。

根据工作流调用选项，请求可附带函数工具定义、JSON Object 响应格式、思考模式和 `max_tokens`。若同时设置客户端级与单次调用级 token 上限，适配器采用较小值；仅在最终回复阶段禁用工具调用时，会发送 `tool_choice: "none"`。

顾问发言、用户裁决后的讨论小结与执行集成说明以 `jsonObject: false` 调用，不发送 `response_format`；宿主按非空文本接收正文。其余结构化业务步骤继续使用 JSON Object 模式。此选择不改变 HTTP 请求体和工具参数的 JSON 格式。

需求分析和执行交付的所有请求使用同一个额度，包括工具往返、语法重试、议程重生成和最终回复修复。独立 PM／编排规划及单独发起的验收请求不使用此统一默认值。输出额度不改变既有输入预算。

## 3. 流式响应

适配器按 Server-Sent Events 解析响应，累积 `content`、`reasoning_content` 和分片的函数工具调用；收到 `[DONE]` 后校验结束原因与结果结构，再返回完整回复或完整工具调用批次。用量信息随完成结果返回，`onText` 可选地接收累积正文预览。

工具调用只在完整批次解析成功后交给工作流宿主；适配器解析流的过程中不会执行工具。适配器将取消、传输失败、无效响应和截断分别标记为 `cancelled`、`transport`、`invalid-response` 和 `truncated`。

## 4. 错误与重试

非成功 HTTP 响应归为传输错误；HTTP 400 的响应详情会做长度限制、控制字符清理和密钥脱敏。请求取消会停止读取流；由超时触发的中止报告为模型请求超时。

对于特定临时网络错误，在没有 `onText` 预览回调的调用中，适配器等待 300 毫秒后最多重试一次。HTTP 错误、无效响应、截断、带预览回调的调用、字段修复及议程重生成不由适配器自动重发。
