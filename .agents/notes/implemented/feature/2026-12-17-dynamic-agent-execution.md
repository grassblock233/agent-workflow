# Agent Note: 用成员管理作用域与动态子图执行任务

Status: implemented

## Problem

任务 10 要求普通 Agent 通过声明式能力成为 SuperAgent：只授予成员管理时能创建、分派、收集和移除成员，但不能改图；授予图编辑时能修改当前子图，但不能借此获得成员管理。管理范围必须受子图、成员数、嵌套深度、模型和工具约束，移除忙碌成员要先停止并保留历史，父子与兄弟子图之间不能互相删除成员。还需要一个“Agent 执行”模块，让编排 Agent 交付任务文档、总结和可执行子图，执行前展示成员、工具、依赖与确认项，运行结束后把过程写进交付。成员实例、完成状态和等待必须在暂停与重启后复用，否则已完成成员会被重复创建或重复调用模型。

## Decision

文本执行的确认与成员身份见[团队任务板](../architecture/2026-12-20-team-board.md)。

编排任务携带最小可执行图 graphExample，明确 config 和数据边端点格式。单靠工具说明时，模型会猜测节点字段并反复提交无效图。示例增加输入用量，仅作为格式参考，仍由引擎校验实际图。

`AgentDefinition` 的 `agentManage` 与 `graphEdit` 是两项独立授权。运行时只在 Agent 运行于成员管理作用域或图编辑作用域时绑定对应工具；普通 Agent 的定义和端口不受影响。

- 成员管理工具由 [@weave/tool-agent-manage](../../../../packages/tool-agent-manage/src/index.ts) 的 `agentTeam` 提供：`list_agents`、`create_agent`、`assign_agent`、`collect_agent`、`stop_agent`、`remove_agent`。授权、上限与生命周期由 [Runtime](../../../../packages/runtime/src/runtime.ts)实现。
- 作用域键：根帧和普通子帧使用 `frameId`；模块编排使用 `module:<slotId>`；成员嵌套管理使用 `<parentScope>#<memberId>`。嵌套作用域的 owner 是成员实例，深度逐层减一，成员 ID 使用 Job 级递增序号 `M<n>`，在不同作用域中全局唯一。
- 帧策略 `FramePolicy` 由 `expand` 结果携带并随父帧继承；`agent-execution` 模块从表单得到 `{members, depth, templates, models}` 并传给执行帧。默认值：成员上限 8、嵌套深度 0、模板为全部工程角色、模型为管理者模型。
- `create_agent` 先检查模板白名单、成员上限、模型与工具：成员模型默认只能是管理者当前模型，可在帧策略中放开；成员工具受工程 grants 约束，写入与 Shell 工具必须也是管理者自身已具备的工具，临时角色固定为只读工具；模板带 `agentManage` 或 `graphEdit` 时要求嵌套深度至少 1，`graphEdit` 还要求管理者自身具备该能力。对应错误码为 `MEMBER_LIMIT`、`TEMPLATE_FORBIDDEN`、`MODEL_FORBIDDEN`、`TOOL_FORBIDDEN`（详情区分 `BEYOND_MANAGER` 与 `PROJECT_GRANT`）、`NESTED_MANAGE_DISABLED` 与 `CAPABILITY_ESCALATION`。
- `assign_agent` 以工具调用键作为等待 ID 登记 assignment，并返回 `childInvocation` 等待；同一响应内并行的 `assign_agent` 由运行时的 `rt.agent` 循环并发执行成员调用，按 assignment 结算并把成员正文与命名输出回填给管理者。成员等待用户回答时，等待 ID 会沿节点 `waits` 向上传递；暂停后恢复沿用成员实例与 invocation，已完成 assignment 不重新调用模型。
- `stop_agent` 与 `remove_agent` 只作用于当前作用域；找不到成员但存在于其他作用域时返回 `MEMBER_FORBIDDEN`（`reason: 'CROSS_SCOPE'`），目标是自己所属嵌套作用域的 owner 时返回 `SELF`。忙碌成员先标记 assignment 为 `stopped`、中止其运行、取消其 invocation 并使其挂起的交互失效，再唤醒等待它的管理者节点；移除随后按成员实例原作用域释放。成员与 assignment 历史保留在 `Job.teams` 和交付中。
- [Agent 执行模块](../../../../packages/workflow-modules/src/agent-execution/index.ts)输入 `task`、可选 `context` 与可选 `graph`，输出 `delivery`。编排 Agent 以 `module:<slotId>` 作用域运行，可通过 `deliver_task_document` 与 `deliver_execution_plan` 交付文档、总结和可执行子图；交付的图立即做整体校验，非法图拒绝并保留上一版。
- 执行前模块生成 `ExecutionPreview`：编排阶段创建的成员、执行图中的 Agent 节点与工具、全部工具名、逐节点上游依赖、所需确认（`confirm`/`question` 节点、`confirm: true` 的内置模块、带 Shell 工具的 Agent）。`confirm` 缺省为真，以 `execution_preview` 交互展示，批准后展开执行子图；`confirm: false` 跳过确认。
- 执行子图通过 `expand` 运行，继承模块策略；子图可包含带 `agentManage` 或 `graphEdit` 的普通 Agent，其作用域分别是执行帧与当前子图。运行结束后交付 `summary`、`taskDocument`、最终 `graph`、`results`、编排阶段 `members`、全部作用域 `teams`、子帧 `edits` 与 `preview`。
- 内置模板工程 `agent-execution` 与工作流 `agent-execution` 提供 `super-agent`、`graph-editor`、`readonly-reviewer` 角色；`super-agent` 带 `agentManage` 与写/Shell 工具，`graph-editor` 只带 `graphEdit`。

## Alternatives considered

- 把成员做成图上的内联子图节点：成员生命周期会与图调度耦合，停止和移除需要重建图；选择独立实例加作用域状态，管理者按 assignment 分派。
- 让 `assign_agent` 立即返回并在后台运行成员：管理者可以并行做别的事，但需要额外的后台任务、失败结算和恢复调度；先采用子调用等待，批次内并行，代价是管理者在等待某个成员时不能亲自停止它，需要同帧另一个管理者或后续步骤处理。
- 仅用管理者自身工具列表限制成员工具：会阻止只读编排者邀请编写模板，本次仍允许管理者按白名单邀请模板，但写入与 Shell 工具必须也是管理者已具备的能力；临时角色永远只读。
- 直到运行结束才汇总成员信息：无法在执行前预览；改为保存 `Job.teams`，在执行前构造预览，运行结束后随交付返回。

## Consequences

管理者等待成员时不能在同一调用中停止或移除该成员；忙碌成员由同帧其他管理者移除时会先停止、取消挂起交互并唤醒等待者，等待者收到 `MEMBER_REMOVED` 或 `MEMBER_STOPPED` 错误结果后继续。模板块成员可通过白名单获得管理者已具备的写入与 Shell 能力，但不能获得管理者没有的写入、Shell 或管理能力。成员等待用户回答期间暂停并恢复不会重复创建实例或重复调用已完成成员。`Job.teams` 会随检查点保存，成员上限按作用域内非 `released` 成员计数，成员 ID 在本次运行内全局唯一。图编辑与另存模块的边界见[运行时图编辑](2026-12-17-runtime-graph-editing.md)。

## Testing

[动态执行集成测试](../../../../tests/integration/agent-execution.test.ts)覆盖：只授予成员管理的 Agent 创建两名成员、并行分派并收集结果，改图工具不可用；模板、成员上限、嵌套管理、模型、越权写入与临时只读角色各自的错误码；停止/恢复后已完成成员不重复创建、等待交互恢复；同帧管理者移除忙碌成员时先停止、取消交互、唤醒等待者并保留历史；嵌套作用域中的自我移除、跨作用域移除与再授权拒绝；执行前预览的成员、工具、依赖与确认项；图编辑与另存模块见相邻笔记。
