# Agent Note: 按操作拆出 Core Service 的查询、重跑、命令与持久化模块

Status: implemented

## Problem

`@weave/core` 的 `Service` 同时承担提供方连接测试、提示词预览、运行与轨迹投影、局部重跑规划、启动与交接、命令、持久化提交以及调度恢复。重跑规划与查询实现直接读取 `this.library`、`this.projects`、`this.ext`、`this.db` 与 `this.filter`，测试和修改只能通过完整 Service 驱动。`persist`、命令与调度状态也混在同一个类中，准备抽取时难以确认每段逻辑真正需要哪些依赖。

## Decision

按操作边界把可独立验证的算法从 `Service` 提出，原方法保留为薄委托；每次只传入该操作使用的依赖或回调，不把整个 Service 作为参数传回助手。

- `providers.ts` 持有供应商错误分类与 `testProvider(id, input, deps)`。依赖只有当前供应商、模型记录、凭据与可选的离线客户端；错误码、状态码、`requestSent` 与 `durationMs` 语义保持不变。
- `queries.ts` 持有提示词预览、运行快照、运行轨迹与工程运行视图/轨迹。`previewPrompt` 只读取工程目录与默认模型；`runSnapshot` 接收加载、工作区记录、导出记录与脱敏函数；`projectRunView` 与 `projectRunTrace` 接收查找、实时快照/轨迹与脱敏回调。
- `runs/rerun.ts` 持有 `rerunOptions`、`planRerun`、`rerunJob`、`previewRerun` 与 `executeRerun`。规划只读取当前工作区、工作流版本、处理器描述与记录校验器；执行前重新读取运行版本并核对 `expectedVersion`，再通过宿主的 `launch` 回调创建、持久化并调度新运行。
- `runs/start.ts` 持有启动资源绑定与输入解析：`prepareStartJob` 固定目录、图、版本与交接校验，`resolveStartInputs` 在会话建立并核对工作区后解析设计规格与需求规格，`prepareProjectStart` 准备附件、工程目录与清单交接。`runs/handoff.ts` 持有交接校验、工程清单交接触发与完成事务内的目标启动 `completeHandoff`；目标创建用保存点保护，失败只记录原错误。
- `commands.ts` 持有暂停/继续/取消、Shell 策略、交互回答（含草稿与 Shell 审批）与外部操作补证。它通过宿主的 `change` 回调保持事务与回滚对象身份，通过 `persist`、`afterCommit`、`schedule`、`lookupInteraction`、`workspace`、`current`、`clearLocks` 等窄回调访问状态；补证在事务外只读探测，事务内重新核对操作版本与工作区版本。
- `runs/persistence.ts` 的 `persistCheckpoint` 构造检查点快照、待调度位置与交互/操作链接，在单个数据库事务内登记文档导出并完成自动交接，再保存运行；提交后发布持久事件、写诊断与运行镜像。事务、保存与提交后动作由宿主回调提供，镜像失败仍只记录日志。一次回答可以在同一事务内连续保存 `node.ready` 和 `interaction.answered`。提交回调使用各次保存的 `next` 和摘要，避免后一次版本号覆盖前一次快照，确保第二次写入失败时磁盘上的版本仍自洽。[基线恢复测试](../../../../tests/integration/baseline-recovery.test.ts)覆盖这一故障。
- `runs/recovery.ts` 的 `recoverRuns` 恢复文件锁、文档与非终态运行：后台 Shell 的未知退出凭证转为失败，已答交互唤醒等待，暂停或等待中的运行不重新调度，无法恢复的检查点保留失败原因。它通过回调使用 Service 的会话、持久化、调度、工程允许判断、已处理集合与运行引用保留入口；按工程取得恢复引用、过滤文档写入和待处理重试由 Service 组合，见[工程互斥协议](2026-12-19-project-lease-protocol.md)。
- `Service` 保留 `rerunPreview`、`rerunFrom`、`previewPrompt`、`snapshot`、`trace`、`projectRunView`、`projectRunTrace` 与 `testProvider` 作为公开入口；`launchRun` 集中创建会话、恢复新运行图、持久化并登记 live 与调度，供重跑执行调用。
- `start`、`startProject`、`control`、`setShellPolicy`、`answer` 与 `prepareReconciliation` 仍由 Service 暴露，内部委托到上述模块；事务、回执、调度队列、恢复位置、工程路由与资源库由 Service 及其现有模块持有。调度队列 `schedule`、`drain`、`idle` 与 `live`、`pending`、`active`、`broken`、`stopping` 状态保留在 Service，避免拆出第二个调度状态持有者；这里的提取只改变组织结构，不改变 REST、事件、检查点、重跑或启动行为。

## Alternatives considered

- 保持全部方法在 Service，只按注释分区。修改提供方测试或重跑预览仍需要完整 Service，无法核对操作所需依赖，也无法在不构造 Core 的情况下测试规划逻辑。
- 把 `Service` 或 `this` 作为参数传给每个助手。实现文件看似拆开，依赖仍隐式穿透整个类，后续更细的抽取和测试隔离没有进展。
- 把重跑规划移到 `@weave/runtime`。重跑依赖工程工作区、工作流版本、文档与数据库版本，属于应用层编排；放进 Runtime 会重新建立对 Core 或 DAO 的依赖。
- 把查询直接放到 HTTP 包。查询返回的是脱敏后的运行快照与轨迹，需要 Core 的投影、Shell 策略与导出记录；HTTP 只负责参数解析与响应编码。

## Consequences

`Service` 中提供方测试、查询、重跑、启动、交接、命令、持久化与恢复入口变为薄委托，具体算法在独立模块中按窄依赖接收数据。重跑预览仍无副作用；执行在规划前核对运行版本与当前工作区，通过 `launchRun` 走原来的持久化与调度路径。启动固定在建立会话并核对工作区后才解析外部规格；自动交接仍在完成事务的保存点内创建目标，失败只登记原错误。提示词预览仍使用当前工程目录和模块元数据；运行快照仍读取当前工作区授权与导出记录并脱敏；命令仍经 `change` 在事务内登记回滚恢复对象身份；检查点保存后的事件、诊断与镜像写入只在提交后发生。

每个提取模块的依赖变化需要同步更新 `Service` 中的组合代码；`planRerun` 读取工作区与工作流版本的方式已改为注入，后续修改重跑资格或预览字段时在这两个位置同步。`Service` 仍是事务、调度、恢复状态的唯一持有者，启动、命令、持久化与恢复的副作用通过回调回到 Service；调度队列不拆出独立状态对象，若后续要把 `live`、`pending`、`active` 迁入调度器，需要连同 `session`、`schedule`、`drain`、`idle`、`close` 一并迁移并保持单一队列。

## Testing

[库测试](../../../../packages/core/tests/library.test.ts)覆盖供应商连接测试分类与提示词预览行为；[服务集成](../../../../tests/integration/service.test.ts)与[工程集成](../../../../tests/integration/projects.test.ts)覆盖快照、轨迹、交互回答与工程运行的实时/文件区别；[重跑集成](../../../../tests/integration/rerun.test.ts)覆盖预览无副作用、版本冲突、缺失输入、活动运行与未知操作阻塞；[需求分析](../../../../tests/integration/requirements.test.ts)、[群聊](../../../../tests/integration/group-chat.test.ts)与[任务执行](../../../../tests/integration/execution.test.ts)覆盖启动、交接、审批与补证；[客户端运行逻辑](../../../../packages/client/tests/runLogic.test.ts)与[浏览器回归](../../../../tests/e2e/README.md)验证预览与重跑界面。
