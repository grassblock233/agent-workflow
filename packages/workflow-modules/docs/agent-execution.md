# Agent 执行

`agent-execution` 模块把一次任务交给编排 Agent：它可以在受控范围内创建成员、分派任务并收集结果，交付任务文档、执行总结与可执行子图；模块先列出执行前预览并等待确认，再展开子图运行，最后把子图、成员和运行中图变更作为交付返回。模块不创建 Git 工作树，也不发布规格文档；需要仓库交付时使用[任务执行](task-execution.md)系列模块。实现见 [agent-execution 入口](../src/agent-execution/index.ts)，模板见[动态执行工作流](../../../templates/workflows/agent-execution/workflow.json)。

## 1. 输入、输出与配置

输入为必填的 `task: String`、可选的 `context: JSON` 和可选的 `graph: Subgraph`。输出为 `delivery: JSON`，字段见 §5。执行子图可以来自输入的 `graph`，也可以由编排 Agent 用 `deliver_execution_plan` 交付；两者都没有时运行失败并报告 `MISSING_EXECUTION_GRAPH`。

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `orchestrator` | `super-agent` | 编排 Agent 的角色模板 |
| `participants` | `[]` | 允许成员管理工具邀请的角色模板；传 `role` 创建临时只读成员不受此表限制 |
| `members` | `6` | 每个管理作用域的成员数量上限 |
| `depth` | `0` | 嵌套管理深度；`0` 表示成员不能再创建或管理成员 |
| `models` | `[]` | 允许成员使用的模型 ID；为空时成员只能使用管理者当前模型 |
| `confirm` | `true` | 展开执行子图前是否展示预览并要求确认 |
| `concurrency` | `4` | 执行子图的活动节点上限，最大按 8 截断 |

表单校验成员上限与并发上限为正整数、深度为非负整数、`models` 与 `participants` 为字符串数组，否则报 `INVALID_LIMIT`、`INVALID_PARTICIPANTS` 或 `INVALID_MODELS`；`confirm` 必须是布尔值；`orchestrator` 与 `participants` 引用的角色模板必须存在且模型支持工具。模块使用严格表单，未声明字段报 `INVALID_MODULE_FIELD`。

## 2. 编排阶段

编排 Agent 在独立的管理作用域 `module:<节点槽 ID>` 中运行，作用域限制来自模块表单。它的任务消息包含任务、上下文、初始执行子图、演示节点配置和数据边格式的 `graphExample`、允许的模板、限制与当前成员。除了自身定义的工具外，运行时只在 Agent 定义声明 `agentManage` 时绑定成员管理工具，声明 `graphEdit` 时也不会在编排阶段开放图编辑，因为当前帧是外层工作流而不是将执行的子图。

编排 Agent 通过两个工具交付：

- `deliver_task_document({title, markdown})`：保存任务文档；执行前预览和交付结果都包含它。
- `deliver_execution_plan({summary, graph?})`：保存总结与可执行子图。省略 `graph` 时沿用输入子图或上一次交付的图；每次提交的图都会立即做入口/出口、整图端口、依赖、环与处理器校验，失败报 `INVALID_EXECUTION_GRAPH` 并保留上一版，成功后可再次调用覆盖。

编排 Agent 没有交付总结时，模块使用其最终正文作为总结；既没有总结也没有可用子图时运行失败。已保存的文档、总结与子图属于节点检查点，暂停恢复后沿用，不要求模型重复交付。

## 3. 执行前预览与确认

在展开子图前，模块生成 `ExecutionPreview` 并写入轨迹 `agent-execution.preview`：

```json
{
  "summary": "……",
  "taskDocument": { "title": "……", "markdown": "……" },
  "members": [{ "id": "M1", "role": "……", "template": "executor", "tools": ["read_file"], "model": "default", "status": "idle" }],
  "agents": [{ "node": "work", "role": "……", "tools": ["read_file"], "model": "default" }],
  "tools": ["read_file", "write_file"],
  "dependencies": [{ "node": "work", "label": "……", "requires": ["start"] }],
  "confirmations": [{ "node": "check", "kind": "confirm", "title": "……" }]
}
```

`members` 是编排阶段在当前作用域创建的全部成员，包含已移除的历史成员；`agents` 列出执行图中的 Agent 节点及其角色与工具；`tools` 汇总成员、Agent 与工具节点的工具名；`dependencies` 按节点列出非反馈入边的来源节点；`confirmations` 列出 `confirm`、`question` 节点，带 `confirm: true` 的内置模块，以及配置了 Shell 工具的 Agent 节点。`taskDocument` 在编排 Agent 未交付文档时省略。

`confirm` 为真时，模块以 `execution_preview` 交互等待“批准”或“取消”；批准后进入执行阶段，取消则运行终止。等待期间暂停与恢复不会重新生成预览或要求重新批准；批准与拒绝只消费一次。`confirm: false` 跳过交互直接执行。

## 4. 执行、成员管理与图编辑

执行子图作为模块节点的子帧展开，入口端口从模块输入的 `task` 和 `context` 按名称取值；子图需要其他入口时应在入口输出声明相应端口并在子图的常量或入口节点中补齐，缺少必填输入由引擎报 `MISSING_REQUIRED_INPUT`。执行帧继承模块策略，嵌套展开的帧继续继承父帧策略。

子图中的普通 Agent 节点按角色定义获得能力：声明 `agentManage` 的 Agent 在当前帧作用域使用成员管理工具；声明 `graphEdit` 的 Agent 使用 `read_graph` 与 `edit_graph` 修改当前子图的未执行节点与连线。两种能力互相独立，只声明成员管理的 Agent 调用 `edit_graph` 时工具未绑定，返回 `TOOL_UNAVAILABLE`。图编辑的原子校验、变更历史与权限边界见 [Core 运行时](../../core/README.md#成员管理动态执行与图编辑)和[运行时图编辑决策](../../../.agents/notes/implemented/feature/2026-12-17-runtime-graph-editing.md)。

成员管理的作用域与限制见 [Core 成员管理](../../core/README.md#成员管理动态执行与图编辑)：成员模板受 `participants` 与工程 grants 约束，写入与 Shell 工具必须也是管理者自身具备的，临时角色只读；成员默认只能使用管理者模型或 `models` 白名单中的模型；嵌套深度为 0 时不能邀请声明了管理能力的模板；跨作用域移除、移除自己、超成员上限、越权工具与模型分别以 `MEMBER_FORBIDDEN`、`MEMBER_LIMIT`、`TOOL_FORBIDDEN`、`MODEL_FORBIDDEN` 等错误码拒绝。成员分派使用子调用等待，同一响应的并行分派会并发执行；成员等待用户回答时，交互沿节点等待向上传递。

## 5. 交付结果与另存模块

子帧完成后模块返回 `delivery`：

| 字段 | 内容 |
| --- | --- |
| `summary` | 编排 Agent 交付的总结 |
| `taskDocument` | 任务文档（若交付） |
| `graph` | 子帧完成时的最终图，包含运行时图编辑结果 |
| `results` | 子帧出口输出 |
| `members` | 编排阶段成员视图，含最近一次分派的状态与正文 |
| `teams` | 本次运行全部管理作用域的成员视图，键为作用域 ID；成员嵌套作用域的键以 `#<成员 ID>` 结尾 |
| `edits` | 子帧的 `GraphEditRecord` 列表 |
| `preview` | 执行前预览 |

子帧阻塞或失败时模块原样返回对应状态，不生成交付；运行取消时模块随之取消。轨迹记录 `agent-execution.document`、`agent-execution.plan`、`agent-execution.preview`、`agent-execution.delivered` 以及团队事件 `team.created`、`team.assigned`、`team.running`、`team.waiting`、`team.completed`、`team.stopped`、`team.failed`、`team.removed` 和图编辑事件 `graph.edit`。

本机运行尚未结束时，可以用 `POST /projects/:id/runs/:runId/save-module` 把根图或某个带子帧的节点槽当前图另存为工程模块；保存执行子图时传入该模块节点槽 ID。另存只新增工程模块资源，不修改原工作流或模板。进入终态或仅存在于 `.weave/runs` 的历史记录只读，不提供该操作；请求返回 `RUN_TERMINAL`。详见[接口参考](../../../docs/backend/api.md#12-工程资源库与连接测试)。

## 6. 模板与验收场景

[动态执行工作流](../../../templates/workflows/agent-execution/workflow.json)从入口接收 `task`，交给 `agent-execution` 模块，并把 `delivery` 连接到出口；默认编排模板为 `super-agent`，允许邀请 `super-agent`、`graph-editor` 与 `readonly-reviewer`，`depth` 为 0，`confirm` 为真。[动态执行工程模板](../../../templates/projects/agent-execution.json)的标识为 `agent-execution`，前提为 `["model","credential"]`，包含上述三个角色与工作流。内置 `super-agent` 声明 `agentManage` 与读写、Shell 工具，可邀请只读模板或具备写入工具的模板；`graph-editor` 只声明 `graphEdit`。

验收场景：只授予成员管理的 Agent 能创建两个成员、并行分派并收集结果，同时改图被拒绝；只授予图编辑的 Agent 能追加测试节点，追加模块节点、写入 Agent 或形成环时整次编辑失败并保留上一版，已完成节点不重放；停止并恢复运行后已完成成员不重复创建；同帧另一个管理者移除忙碌成员时先停止、取消挂起交互、唤醒等待者并保留历史；成员不能移除自己或父作用域成员，嵌套深度用尽后不能再授权管理；成员上限、模型、越权写入与未知模板均有明确错误码。运行子图另存为模块后原工作流不变，模块可独立打开并在新工作流中调用运行。

参见[动态执行集成测试](../../../tests/integration/agent-execution.test.ts)和[执行前预览渲染](../../../packages/client/src/approval/PromptDetails.tsx)。
