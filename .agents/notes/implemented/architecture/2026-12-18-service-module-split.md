# Agent Note: 按操作拆出 Core Service 的查询与重跑模块

Status: implemented

## Problem

`@weave/core` 的 `Service` 同时承担提供方连接测试、提示词预览、运行与轨迹投影、局部重跑规划、启动与交接、命令、持久化提交以及调度恢复。重跑规划与查询实现直接读取 `this.library`、`this.projects`、`this.ext`、`this.db` 与 `this.filter`，测试和修改只能通过完整 Service 驱动。`persist`、命令与调度状态也混在同一个类中，准备抽取时难以确认每段逻辑真正需要哪些依赖。

## Decision

按操作边界把可独立验证的算法从 `Service` 提出，原方法保留为薄委托；每次只传入该操作使用的依赖或回调，不把整个 Service 作为参数传回助手。

- `providers.ts` 持有供应商错误分类与 `testProvider(id, input, deps)`。依赖只有当前供应商、模型记录、凭据与可选的离线客户端；错误码、状态码、`requestSent` 与 `durationMs` 语义保持不变。
- `queries.ts` 持有提示词预览、运行快照、运行轨迹与工程运行视图/轨迹。`previewPrompt` 只读取工程目录与默认模型；`runSnapshot` 接收加载、工作区记录、导出记录与脱敏函数；`projectRunView` 与 `projectRunTrace` 接收查找、实时快照/轨迹与脱敏回调。
- `runs/rerun.ts` 持有 `rerunOptions`、`planRerun`、`rerunJob`、`previewRerun` 与 `executeRerun`。规划只读取当前工作区、工作流版本、处理器描述与记录校验器；执行前重新读取运行版本并核对 `expectedVersion`，再通过宿主的 `launch` 回调创建、持久化并调度新运行。
- `Service` 保留 `rerunPreview`、`rerunFrom`、`previewPrompt`、`snapshot`、`trace`、`projectRunView`、`projectRunTrace` 与 `testProvider` 作为公开入口；`launchRun` 集中创建会话、恢复新运行图、持久化并登记 live 与调度，供重跑执行调用。
- 事务、回执、调度队列、恢复位置、工程路由与资源库仍在 Service 及其现有模块；这里的提取只改变组织结构，不改变 REST、事件、检查点或重跑行为。

## Alternatives considered

- 保持全部方法在 Service，只按注释分区。修改提供方测试或重跑预览仍需要完整 Service，无法核对操作所需依赖，也无法在不构造 Core 的情况下测试规划逻辑。
- 把 `Service` 或 `this` 作为参数传给每个助手。实现文件看似拆开，依赖仍隐式穿透整个类，后续更细的抽取和测试隔离没有进展。
- 把重跑规划移到 `@weave/runtime`。重跑依赖工程工作区、工作流版本、文档与数据库版本，属于应用层编排；放进 Runtime 会重新建立对 Core 或 DAO 的依赖。
- 把查询直接放到 HTTP 包。查询返回的是脱敏后的运行快照与轨迹，需要 Core 的投影、Shell 策略与导出记录；HTTP 只负责参数解析与响应编码。

## Consequences

`Service` 中提供方测试、查询与重跑入口变为薄委托，具体算法在独立模块中按窄依赖接收数据。重跑预览仍无副作用；执行在规划前核对运行版本与当前工作区，通过 `launchRun` 走原来的持久化与调度路径。提示词预览仍使用当前工程目录和模块元数据，运行快照仍读取当前工作区授权与导出记录并脱敏。

每个提取模块的依赖变化需要同步更新 `Service` 中的组合代码；`planRerun` 读取工作区与工作流版本的方式已改为注入，后续修改重跑资格或预览字段时在这两个位置同步。`Service` 仍是事务、调度、恢复与命令的唯一持有者；后续继续拆分启动、交接、命令与调度时沿用同样的窄依赖方式，避免重新引入对整类的访问。

## Testing

[库测试](../../../../packages/core/tests/library.test.ts)覆盖供应商连接测试分类与提示词预览行为；[服务集成](../../../../tests/integration/service.test.ts)与[工程集成](../../../../tests/integration/projects.test.ts)覆盖快照、轨迹与工程运行的实时/文件区别；[重跑集成](../../../../tests/integration/rerun.test.ts)覆盖预览无副作用、版本冲突、缺失输入、活动运行与未知操作阻塞；[客户端运行逻辑](../../../../packages/client/tests/runLogic.test.ts)与[浏览器回归](../../../../tests/e2e/README.md)验证预览与重跑界面。
