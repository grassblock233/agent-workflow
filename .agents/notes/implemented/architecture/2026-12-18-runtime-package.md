# Agent Note: 抽出 Runtime 执行环境

Status: implemented

## Problem

节点执行环境此前全部位于 `@weave/core`：`runtime.ts`、`handlers.ts`、`base-nodes.ts`、`calls.ts`、`tool-library.ts`、`memory/` 与 `projection.ts` 合计约 3,000 行。`Runtime` 的 `Config` 直接持有具体 `Library` 与 `Events`，并依赖 `./catalog` 的 `item`、`resolveModel` 与 `builtins`；投影函数依赖运行内部 `Job`。执行单元测试（基础节点、记忆容量、Agent 任务拼装）必须创建完整 `Service` 与数据库，无法只带模拟宿主运行，也无法验证执行包对 Core 的反向依赖。

## Decision

建立 `@weave/runtime`，由它拥有节点处理器、Agent 调用宿主、成员作用域、记忆池、图编辑与运行投影；Core 继续拥有应用服务、调度、持久事件、事务、恢复位置与工程协调。

- 迁入 `runtime.ts`、`handlers.ts`、`base-nodes.ts`、`agent-helpers.ts`、`calls.ts`、`graph-tools.ts`、`tool-library.ts`、`projection.ts` 与 `memory/`。`Job`、`Runtime`、`Config` 与投影函数通过受限子路径 `@weave/runtime/host` 导出，只有 Core 宿主跨包导入。[包边界测试](../../../../tests/integration/package-boundaries.test.ts)检查该子路径的值导入、类型导入、类型查询、重新导出和字面量动态导入。
- `Config.library` 改为 `RuntimeLibrary`，只暴露 `secrets`、当前工作区、当前供应商与凭据查询；`Config.events` 改为 `notify(notice)`，只发布运行瞬时通知。Core 在构造时适配现有 `Library` 与 `Events`；`limit`、`locks`、`shutdown` 仍由 Core 创建并在运行间共享。
- `builtins`、`item` 与 `resolveModel` 移到 Runtime 的 `catalog.ts` 作为单一实现，Core 从 `@weave/runtime` 导入；Runtime 不再依赖 `@weave/core` 的 `catalog`、`events` 或 `public`。业务处理器与表单由 Core 通过 `handlers(catalog, extensions)` 传给 `createWorkflow`；默认业务扩展仍由 Core 的 `templates.ts` 装配；工具目录仍读取 Workflow Modules 的公开子路径。
- Core 根入口继续转发 `types` 与 `Extensions`；`@weave/runtime` 包入口提供处理器注册、调用与递归解析、工具目录与提示词预览、Agent 任务拼装与纯目录查询。运行内部状态只从 `/host` 暴露。
- 执行单元测试迁到 `packages/runtime/tests/`：`agent-helpers.test.ts`、`base-nodes.test.ts`、`memory.test.ts` 不再导入 Core。使用真实 Service 的工程角色、事件源与集成场景留在 Core、HTTP 与根集成测试。
- 包清单按实际导入收窄：Core 移除 `system-prompt`、`tool-agent-manage`、`tool-ask-user`、`tool-shell` 依赖并声明 `@weave/runtime`；Runtime 声明 contracts、workflow、workflow-modules、agent-node、system-prompt、tool 与工具包、llm-api、log。包边界测试在 `@weave/runtime` 出现后启用 P4 规则：Runtime 不得导入 Core、Projects、HTTP 或 DAO。

## Alternatives considered

- 只给 `Config` 加接口而把运行时文件留在 Core。接口能减少具体类型依赖，但执行单元测试仍要创建 Service，Runtime 对 `catalog` 的引用仍在 Core 内部，无法验证独立执行包与反向依赖边界。
- 让 Runtime 继续持有 `Library` 或 `Events` 的完整类型。这样 Runtime 仍依赖 Core 的凭据、资源和事务语义；把凭据或连接队列带入执行包，也会让派发时的当前授权检查难以单独核对。
- 把 `Job`、`Runtime` 与投影也放到包入口。HTTP、客户端或后续工具包可能直接读取内部运行状态，绕过脱敏投影与宿主所有权；改用 `/host` 子路径把内部状态限定给 Core。
- 把 `builtins`、`item`、`resolveModel` 放到 Contracts。Contracts 是纯类型包，没有运行时；放到新的通用包又超出当前只拆出必要职责的范围，因此由 Runtime 持有并由 Core 导入。

## Consequences

Core 的运行编排代码通过 `@weave/runtime/host` 与 `@weave/runtime` 组合执行环境；Runtime 可以被独立测试，包依赖无环。执行单元测试迁移后，基础节点、记忆与 Agent 任务测试无需数据库或 Service；真实运行、恢复、审批、记忆池与成员管理仍由集成测试覆盖。

Core 适配器必须保持原有可见行为：当前工作区与供应商按运行所属工程核对，凭据只在派发模型请求时读取，成员与图编辑在正式运行作用域内绑定，投影在 Core 再次脱敏。`Config.library` 或通知函数的形状变化时同步更新 Core 构造处。运行时与宿主的状态划分保持：Runtime 不持有调度队列、数据库事务或持久事件，Core 不重新实现节点处理器与 Agent 循环。修改运行内部状态或投影类型时同时核对 `/host` 导出与 Core 的脱敏入口。

## Testing

[Agent 任务测试](../../../../packages/runtime/tests/agent-helpers.test.ts)、[基础节点测试](../../../../packages/runtime/tests/base-nodes.test.ts)与[记忆测试](../../../../packages/runtime/tests/memory.test.ts)在 Runtime 包内运行；[工程角色测试](../../../../packages/core/tests/agent.test.ts)与[事件源测试](../../../../packages/core/tests/events.test.ts)验证 Core 兼容入口；[服务集成](../../../../tests/integration/service.test.ts)、[Agent 运行](../../../../tests/integration/agent-run.test.ts)、[记忆池](../../../../tests/integration/memory-pools.test.ts)、[群聊](../../../../tests/integration/group-chat.test.ts)、[模块调用](../../../../tests/integration/calls.test.ts)与[关闭恢复](../../../../tests/integration/shutdown.test.ts)覆盖跨包执行、恢复与权限；[工作台契约测试](../../../../tests/integration/workbench-contract.test.ts)覆盖当前资源与归档恢复；[包边界测试](../../../../tests/integration/package-boundaries.test.ts)检查依赖方向。
