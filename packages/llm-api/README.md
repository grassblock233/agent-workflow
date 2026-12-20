---
description: "统一 Chat Completions 与 Responses 的消息、工具调用、流式事件和请求错误。"
kind: "package-reference"
---

# @weave/llm-api

## 概述

`@weave/llm-api` 使用 OpenAI TypeScript SDK 封装 Chat Completions 和 Responses。两套协议共享消息、进度和最终响应类型。宿主提供模型、历史与凭据，客户端只负责一次逻辑请求及其网络重试。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 离线请求示例

以下示例注入固定响应，可离线运行。接入真实模型时将 `transport` 替换为 `apiKey`，提供实际模型 ID 和能力。

```ts
import { createClient, deepseek, message } from '@weave/llm-api';

const model = deepseek('fixture', 128000, 65536, 'chat');
const client = createClient(model, {
  transport: async () => ({
    choices: [{ message: { content: '去掉标题首尾空格' }, finish_reason: 'stop' }],
  }),
});
const reply = await client.complete({ messages: [message('说明标题规则')] });
console.log(reply.status, reply.text);
```

`complete(request)` 与 `stream(request)` 均返回一个 `Promise<Reply>`。流式调用通过 `onEvent` 收到 `text`、`reasoning`、`reasoning-summary`、`arguments`、`usage` 和 `retry` 通知。工具派发必须等待最终结果。`transport(body, signal)` 取代 SDK 请求，流式时返回异步序列。要经过 SDK 验证实际请求编码，可注入 `fetch`。

### 本地模型校验

`deepseek(id, window, maxOutput, protocol)` 使用 DeepSeek 协议根地址，默认协议为 `chat`，也可选 `responses`。自定义服务可直接构造 `Model`。`baseURL` 填 HTTP 或 HTTPS 协议根地址。`credential` 是引用，凭据值单独传入客户端选项。缺少 SDK 凭据报 `MISSING_CREDENTIAL`。

宿主初始化官方 Flash 模型时使用 `DEFAULT_MODEL_WINDOW`（1,048,576）和 `DEFAULT_MAX_OUTPUT`（393,216），对应[模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/)与[对话补全](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)的容量。直接调用预设时仍须传入容量。[validateModel](src/types.ts) 要求 `window`、`maxOutput` 和可选的 `maxInput`、`outputCapability` 为正安全整数，且 `maxOutput < window`。

当源地址为 `https://api.deepseek.com` 且模型命中本地清单时，静态输出上限取 393,216 和显式 `outputCapability` 中较小者，超限报 `MODEL_OUTPUT_LIMIT`。其他连接按显式能力约束。校验不查询供应商。请求级 `maxOutput` 只能在模型上限内调整。不支持工具的模型携带工具声明时报 `TOOLS_NOT_SUPPORTED`。

### 请求时限

模型的 `jsonObject` 可选布尔值声明原生 JSON 对象输出能力。调用方决定是否请求。请求的 `jsonObject: true` 在 Chat 中映射到 `response_format`，在 Responses 中映射到 `text.format`，两者的类型均为 `json_object`。不传时省略该选项。内容结构与字段合法性由调用方检查。

| 客户端选项 | 默认值 | 作用 |
| --- | ---: | --- |
| `firstMs` | 120,000 ms | 每次尝试到首个有效输出的等待时间 |
| `idleMs` | 120,000 ms | 流式有效增量之间的等待时间 |
| `totalMs` | 1,800,000 ms | 同一次逻辑请求的总时限，含退避和所有尝试 |
| `retries` | 2 | 首次发送之外的最大网络重试次数 |
| `backoffMs` | 1,000 ms | 指数退避基数，附小于基数四分之一的随机延迟 |

`request.signal` 与总时限共同约束网络调用和退避等待。自定义传输必须响应取消信号。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>协议映射、完整性检查与网络重试</summary>

### 调用与回填

| 内容 | Chat Completions | Responses |
| --- | --- | --- |
| 历史 | `messages`，助手正文与 `tool_calls` 同属一条消息 | `input`，消息与函数调用分别编码，`store: false` |
| 输出预留 | DeepSeek 使用 `max_tokens`，其他供应商使用 `max_completion_tokens` | `max_output_tokens` |
| 工具声明 | `function` 包裹定义 | 函数字段直接展开，`strict: false` |
| 调用与结果 | 调用 `id` 对应结果 `tool_call_id` | `function_call` 与 `function_call_output` 共用 `call_id` |
| 思考强度 | `reasoning_effort`。DeepSeek 开启时另发 `thinking.type=enabled`，关闭时只发 `thinking.type=disabled` | `reasoning.effort`，关闭时为 `none` |
| 私有续传 | `reasoning_content` | 请求 `reasoning.encrypted_content`，保留相应推理项 |

DeepSeek 由 `provider=deepseek` 或官方 API 源识别。Chat 的 `reasoning_content` 通过 `reasoning` 事件提供临时预览，完整值保留在同源续传块。摘要增量单独发送，Responses 加密数据仅用于续传。调用方应避免记录原始事件。

Chat 按调用位置合并交错的 ID、名称和参数分片，最终按位置排序。Responses 读取终态的 `output`，缺失时按 `output_index` 整理已取得的项。输出项 ID 不能代替函数的 `call_id`。`encode` 仅将 `provider-data` 发回供应商、根地址、协议和模型 ID 均相同的来源。

例如一次响应先说明意图，再调用两次 `read_file`。即使 B 先于 A 返回，下一次请求仍要保留原助手消息的完整 `blocks` 和各自带 `callId` 的工具结果。不能按工具名合并同名调用。

```mermaid
sequenceDiagram
    participant A as Agent
    participant L as 模型客户端
    participant M as 模型服务
    participant T as 工具执行器
    A->>L: 消息、工具声明和参数
    L->>M: 按协议请求
    M-->>L: 正文及 A、B 的参数片段
    L-->>A: 增量进度
    M-->>L: 响应结束
    L-->>A: 完整正文和两个调用块
    A->>T: 派发已校验调用
    T-->>A: 结果 B、结果 A
    A->>L: 原助手消息和按 ID 配对的结果
```

### 完整性先于工具执行

| 结果 | 处理边界 |
| --- | --- |
| `completed` | 结束原因是 `stop`、`tool_calls` 或 `completed`，且有正文或调用。按块处理原生调用 |
| `incomplete` | 截断、有效输出后超时或断流。保留可用片段，`blocks` 为空，即使 A 的参数完整也不能先派发 A |
| `failed` | 协议错误、请求失败或明确超窗。检查 `code`，无可执行块 |
| `cancelled` | 调用方取消，停止重试，不把片段发布为完成结果 |

同一响应内调用 ID 为空或重复时报 `INVALID_CALL_ID`。仅有公开摘要或私有续传信息时报 `EMPTY_RESPONSE`。ID 合法但某次调用的参数无法解析时，仅该调用的 `invalid` 保存原始参数，`arguments` 置为 `null`，由执行器回填错误。其他有效调用可继续执行。

### 重试边界

SDK 内置重试关闭。未产生有效输出时，连接故障、暂时超时、可重试标记及 HTTP 408、429、500、502、503、504 可按配置退避。正文、公开摘要、协议续传、调用标识、名称或参数到达后停止自动重试。空帧和仅用量通知不算有效输出。

明确超窗映射为 `CONTEXT_LENGTH_EXCEEDED`，由 [Agent](../agent-node/README.md) 协调强制压缩。中断后的用户重发使用新请求 ID，参数纠错属于下一业务步骤，任务阻塞后的重新编排归[业务模块](../workflow-modules/README.md)。这些操作不复用网络重试次数。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [上下文](../context/README.md)维护本地历史、输入预算与独立总结请求。
- [工具执行器](../tool/README.md)校验调用参数、执行授权策略并生成模型可见结果。
- [日志](../log/README.md)区分输入、输出和缓存命中。用量缺失时保持未知。
- 对照[官方 SDK](https://developers.openai.com/api/docs/libraries)、[协议迁移说明](https://developers.openai.com/api/docs/guides/migrate-to-responses)、[DeepSeek 接入说明](https://api-docs.deepseek.com/)和 [DeepSeek Responses](https://api-docs.deepseek.com/guides/responses_api/)检查供应商配置。

-----

<a id="model-experience"></a>
## 模型体验

模型接收本次请求显式提供的历史和工具定义。客户端不自动追加旧对话。`reply.text` 只包含正文，公开推理摘要和协议续传块分别保存。文字中写出 `finalize_plan()` 或一段 JSON 不会触发原生工具调用。

模型和角色可在请求级别设置输出预留与温度。上下文总结也使用当前模型，但请求不声明工具，历史中的调用只作为文字材料。

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制

支持多轮文本和原生函数工具。接口没有图像、音频或强制整份响应符合 JSON Schema 的选项。工具参数仍有独立 Schema。协议路径可配置不代表特定供应商已经支持全部组合。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>源码、离线验证和实测入口</summary>

| 文件 | 职责 |
| --- | --- |
| [src/index.ts](src/index.ts) | SDK 请求、取消、时限和重试 |
| [src/types.ts](src/types.ts) | 模型、消息、进度和终态类型，预设与校验 |
| [src/wire.ts](src/wire.ts) | 请求编码、分片聚合与完整性检查 |

### 验证

从根目录运行 `node --import tsx --test packages/llm-api/tests/*.ts`。[固定协议样本](tests/protocol.test.ts)覆盖两协议的流式和非流式组合、来源隔离、调用完整性与重试。

### 真实模型测试

显式运行 `WEAVE_LIVE=1 node --import tsx tests/live/provider.ts` 会向配置的供应商发出收费请求。[脚本](../../tests/live/provider.ts)先流式获得工具调用，再在内存处理虚构标题并按调用 ID 非流式回填。单次输出最多 1,024 Token，关闭自动重试。离线套件不执行此脚本。范围与限制见[实测记录](../../tests/live/README.md)。

</details>
