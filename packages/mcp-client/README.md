---
description: "通过官方 MCP SDK 提供双传输连接、分页工具发现、调用结果转换、探测与统一错误。"
kind: "package-reference"
---

# @weave/mcp-client

## 公开接口

`createMcpConnection(options)` 或 `connectMcp(options, signal?)` 创建 `McpConnection`。选项包含 `identity`（至少 `serverId`，可带 `workspaceId`、`runId`、`instanceId`、`connectionId`、`configGeneration`）、`transport`、超时和可选的 `createTransport`、`onStateChange`、`onStderr`、`secrets`、`maxTextChars`、`maxPages`、`maxTools`、`maxSchemaBytes`。连接对象提供 `connect(signal?)`、`listTools(options?)`、`callTool(rawName, args?, options?)`、`close()`，以及 `state`、`stats()`、`stderr()`、`serverInfo`、`capabilities`、`lastError`。`stats()` 统计 `initialize`、`toolsList`、`toolCalls`、`connects`、`closes`。

`probe(options, { signal?, timeoutMs?, maxPages?, maxToolNames? })` 执行一次连接、读取身份与工具名并总是关闭，不发布目录。`validateMcpClientConfig` 校验传输与超时；`convertToolDescriptor`、`publicToolName`（别名 `normalizeToolName`）、`validateToolInputSchema`、`toolCatalogRevision` 是纯转换函数；`convertCallToolResult`、`createRedactor` 处理结果；`createSdkTransport` 和 `StderrCollector` 分别提供默认传输工厂与 stderr 缓冲。

## 行为与边界

配置要求 stdio 的 `command` 非空，HTTP 默认 HTTPS 且仅回环允许明文 HTTP，拒绝 URL 内凭据与未解析的 `${credential:REF}`。请求超时与取消通过 `AbortSignal` 传递；stdio 子进程的 stdout 专用于协议，stderr 独立捕获、限长并脱敏。连接身份、目标重连和配置代次由调用方注入，本包不自动重连、不重试业务调用。

`listTools` 最多读取 16 页、512 项和单 Schema 64 KiB；重复游标、超出页数或项数、分页中途失败都会设置 `complete: false` 并保留诊断，不会把不完整目录当作成功目录。每个工具校验名称、描述与输入 Schema：拒绝外部 `$ref`、无法解析的引用循环、超深或超大 Schema、未知关键字；Schema 用 SDK 自带的 AJV 校验器本地编译。规范化名称形如 `mcp__<serverId>__<tool>`，非法字符、保留名 `load_tools`、超长或碰撞时使用截短前缀加 SHA-256 摘要，仍碰撞则两个条目都拒绝。重复原名也全部拒绝并报告。

`callTool` 用原始工具名发送请求：成功返回 `completed`；服务返回 `isError` 或 JSON-RPC 错误返回 `business_error`，不自动重试；发送前失败返回 `not_sent`；发送后超时、取消或断线无法证明终态时返回 `unknown`，并保留 `operationId` 与 `sent` 标记。文本块按顺序拼接并按 `maxTextChars` 截断；`structuredContent` 只保留合法 JSON 且与重复文本去重；图像、音频和嵌入二进制只输出类型与不支持提示，不携带 Base64。错误、诊断与结果中的已解析传输凭据会替换为 `[redacted]`。`close()` 受 `closeTimeoutMs` 限制，无法确认时返回 `closed: false, cleanupPending: true`，可用同一次关闭重试确认；`probe` 分别报告探测结果与关闭结果。

## 示例

```ts
import { connectMcp, probe } from '@weave/mcp-client';

const connection = await connectMcp({
  identity: { serverId: 'github', connectionId: 'conn-7' },
  transport: { type: 'stdio', command: 'node', args: ['server.mjs'], env: { TOKEN: 'resolved-value' } },
  startupTimeoutMs: 10_000,
  toolCallTimeoutMs: 30_000,
  closeTimeoutMs: 5_000,
});
const catalog = await connection.listTools();
const echo = catalog.tools.find(tool => tool.rawName === 'get_issue');
if (echo) {
  const result = await connection.callTool(echo.rawName, { number: 42 });
  if (result.ok) console.log(result.result?.modelContent);
}
await connection.close();

const tested = await probe({
  identity: { serverId: 'github' },
  transport: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
});
console.log(tested.connected, tested.listed, tested.closed);
```

## 开发与验证

在仓库根目录执行 `node --import tsx --test packages/mcp-client/tests/*.test.ts`。测试完全离线：stdio 用本地子进程脚本，HTTP 用回环 `node:http` MCP 模拟服务，覆盖双传输、分页、重复游标、非法 Schema、名称碰撞、超时、取消、关闭、stderr、凭据缺失与结果转换。
