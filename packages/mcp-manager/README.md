---
description: "按版本化配置管理 MCP 连接用途、凭据解析、重连退避、引用计数与清理阻塞。"
kind: "package-reference"
---

# @weave/mcp-manager

## 公开接口

`new McpManager({ credentialResolver?, clock?, random?, createClient?, transportFactory?, stableResetMs?, probeTimeoutMs?, onEvent? })` 创建管理器。配置按 `connectionId` 管理，`validate(input)` 返回 `{ ok, config?, diagnostics }` 且不调用凭据解析回调；`apply(config, { expectedVersion? })` 校验并写入版本化配置，返回 `{ config, status, fingerprint }`；`acquire({ connectionId, purpose: 'catalog' | 'business', workspaceId?, runId?, instanceId?, signal?, expectedCatalogRevision? })` 返回带 `callTool`、`release`、`catalog`、`connectionGeneration`、`configGeneration` 和身份字段的租约；`release(lease)`、`status()`/`status(id)`、`catalog(id)`、`restart(id)`、`refresh(id)`、`probe(draftOrId, options?)`、`credentialsChanged(ref?)`、`remove(id)` 与 `dispose()` 完成其余操作。`subscribe(listener)` 或 `onEvent` 接收 `status` 与 `catalog` 事件。

`extractCredentialRefs`、`resolveTransportTemplates` 与 `targetFingerprint` 分别提取凭据引用、生成已解析传输配置、计算目标指纹。`McpManagerError` 携带 `code`、`diagnostics` 与 `details`；错误码包括 `MCP_INVALID_CONFIG`、`MCP_VERSION_CONFLICT`、`MCP_DISABLED`、`MCP_SERVER_NOT_FOUND`、`MCP_CREDENTIALS_MISSING`、`MCP_CLEANUP_PENDING`、`MCP_CATALOG_INCOMPLETE`、`MCP_CATALOG_CHANGED`、`MCP_UNAVAILABLE`、`MCP_ABORTED`、`MCP_IN_USE` 与 `MCP_DISPOSED`。

## 行为与边界

配置版本通过 `version`/`expectedVersion` 做并发控制，缺失 `version` 时自动递增。目标指纹覆盖解析后的传输字段（含凭据引用模板但不含凭据值）、超时、重连策略、工具加载方式和独占资源键，不包含显示名称、启用状态和版本。仅修改显示名称或版本不会替换活动连接；目标变化、启用或停用会关闭旧代连接并递增代次，旧代回调按连接代次丢弃，旧事件不会覆盖新状态。启用后管理器建立一次目录连接获取完整目录并保留缓存，关闭连接后状态为 `idle`；目录不完整时保留旧缓存并标记 `stale`，业务连接初始化会复核目录指纹，不一致或目录不完整会拒绝继续调用。

凭据只在建立连接时通过 `credentialResolver(ref)` 解析；配置里的 `${credential:REF}` 仅允许出现在 stdio `env` 或 HTTP `headers` 的值中，出现在命令、参数、目录或 URL 中会被校验拒绝；`token`、`secret`、`password`、`api_key`、`authorization`、`cookie`、`session` 等敏感字段禁止保存字面值，只能使用引用或 `Bearer`/`Basic` 前缀加引用。缺失凭据进入 `waiting-credentials` 且不消耗重试次数；`credentialsChanged(ref?)` 只处理引用对应凭据的配置，值未变化时保留连接，变化或从缺失恢复时重建连接并递增代次。解析后的值不写入状态、事件、指纹或 URL，客户端会进一步脱敏。

临时探测、目录连接和业务连接分别管理：探测不发布目录；目录连接按用途共享；业务连接按 `workspaceId`、`runId`、`instanceId`、`connectionId` 和配置代次隔离并按引用计数释放。连通性故障按 `initialDelayMs` 翻倍、加入 ±10% 抖动并截到 `maxDelayMs` 退避，连续尝试超过 `maxAttempts` 进入 `failed`，稳定在线 `stableResetMs`（默认 60 秒）后清零，`restart` 立即清零并重建。独占资源键通过队列串行化，等待中的 `acquire` 可被 `AbortSignal` 取消。关闭超时或失败记录 `cleanupPending` 和状态 `cleanup-pending`，此后 `acquire`、`restart` 和启用配置会被 `MCP_CLEANUP_PENDING` 阻塞，直到再次尝试关闭确认完成后解锁。`dispose()` 取消重连与探测、关闭全部连接并返回未确认清理的 `connectionId`。

## 示例

```ts
import { McpManager } from '@weave/mcp-manager';

const manager = new McpManager({
  credentialResolver: ref => process.env[ref],
});
const validation = manager.validate({
  connectionId: 'conn-7',
  version: 1,
  name: '团队代码托管',
  enabled: true,
  transport: {
    type: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer ${credential:GITHUB_TOKEN}' },
  },
  reconnect: { enabled: true, maxAttempts: 10, initialDelayMs: 500, maxDelayMs: 30_000 },
});
if (!validation.ok) throw new Error(JSON.stringify(validation.diagnostics));
await manager.apply(validation.config!);
const lease = await manager.acquire({
  connectionId: 'conn-7',
  purpose: 'business',
  workspaceId: 'project-a',
  runId: 'run-1',
  instanceId: 'review',
});
const result = await lease.callTool('get_issue', { number: 42 });
if (result.outcome === 'unknown') {
  // 发送后断线或超时：结果未知，先核对外部效果，不要重发。
}
await lease.release();
await manager.dispose();
```

## 开发与验证

在仓库根目录执行 `node --import tsx --test packages/mcp-manager/tests/*.test.ts`。测试使用可注入时钟、假客户端和本地 stdio 模拟服务，覆盖配置版本、目标指纹、名称热更新、三种连接用途、引用计数、凭据缺失与轮换、脱敏、重连退避与稳定重置、手动重启、独占资源排队取消、清理阻塞解锁和销毁。
