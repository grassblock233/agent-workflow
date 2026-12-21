# Agent Note: 运行时以整图校验原子编辑子图

Status: implemented

角色公开字段与画布输入规则由[终结正文](../architecture/2026-12-20-agent-final-text.md)更新。

## Problem

动态执行要求获得图编辑能力的 Agent 在当前子图运行期间修改未执行节点的配置与连线；非法修改必须整次失败并保留上一版，已完成节点不能重放，运行中的变更要留历史并可查看，还要能把运行中实际形成的子图另存为可复用模块。直接让模型改整图 JSON 既难构造又不可审计，先改线再校验会留下半成品，允许编辑任意节点则会越过编辑者自身的工具与授权。

## Decision

[图引擎](../../../../packages/workflow/src/index.ts)增加 `editGraph(run, frameId, operations, info)`，一次提交一组原子操作：`addNodes`、`updateNodes`、`removeNodes`、`addEdges`、`removeEdges`。帧增加可选 `policy` 与 `edits`，`expand` 结果可携带 `policy` 并在缺省时继承父帧策略。

- 编辑前检查：帧必须存在且运行中、未处于阻塞收尾（`draining`）、未被取消；`removeNodes` 只允许未执行或已跳过的节点，`updateNodes` 与增删连线的目标节点只允许 `pending` 或本次新增；运行中、等待中、已展开、已完成的节点都拒绝修改。
- 操作按“移除节点（连同关联边）→ 更新节点配置/标签 → 增加节点 → 删除边 → 增加边”的顺序应用到克隆图；节点配置为整体替换，标签传 `null` 删除；删除边按完整边对象匹配。`start`/`end` 等端点节点不允许增删改，端口与环由引擎校验。
- 全部操作应用到候选图后执行一次 run 模式的 `validate`（含处理器校验、端口类型、重复来源、环和可达性）；校验失败直接抛错，原图与槽位不变。校验通过后才替换 `frame.graph`，为新增节点建立 `fresh` 槽位，删除被移除节点的槽位；已完成槽位保持不动，因此不会重放。
- 每次成功编辑记录 `GraphEditRecord`：时间、编辑者角色名、执行编辑的节点槽 ID、可选原因、前后节点/边数量，以及新增/修改/删除节点的摘要与前后配置、增删的完整边。记录追加到 `frame.edits`，`PublicFrame.edits` 与运行交付都包含它，轨迹追加 `graph.edit` 事件。
- [Runtime](../../../../packages/runtime/src/runtime.ts)只在 Agent 声明 `graphEdit` 且本调用没有被显式关闭图工具时绑定 `read_graph` 与 `edit_graph`。绑定前由宿主做能力检查：新增或修改 `module`、`call`、`subgraph` 节点被拒绝；新增或修改 `tool`/`agent` 节点涉及写入与 Shell 工具时，工具必须是编辑者自身已具备的；`agent` 节点配置不得新授予 `agentManage` 或 `graphEdit`；端点节点禁止增删改。检查失败以 `ENDPOINT_NODE_FORBIDDEN`、`NODE_EDIT_FORBIDDEN` 或 `CAPABILITY_ESCALATION` 返回，校验失败从错误信息提取 `CYCLE`、`INVALID_PORT` 等代码并保留完整消息。
- `read_graph` 返回当前子图的图、可编辑节点与正在执行的节点。`edit_graph` 的工具参数是上述操作批次，失败时返回错误码与消息，模型可修正后重试。
- 另存模块：`POST /projects/:id/runs/:runId/save-module` 只对本机未结束运行生效，请求体 `{name, description?, nodeInvocationId?}`；`nodeInvocationId` 定位运行中带 `child` 子帧的节点槽并保存该子帧当前图，省略时保存根图。保存复用工程模块创建（新模块必须有恰好一个入口和至少一个出口、整图通过 draft 校验），只新增当前模块资源，不修改原工作流或模板；终态运行与工程镜像返回 `RUN_TERMINAL`。响应为新建的 `Resource<ProjectModule>`。
- 客户端画布通过双击节点和面包屑切换图层，侧卡展示当前层的节点槽与图变更历史。历史快照只读，不提供独立运行详情页或逐帧“另存为模块”表单。当前统一画布与终态只读见[统一画布和运行时隔离](../architecture/2026-12-19-unified-workbench.md)。

## Alternatives considered

- 允许模型提交完整图替换：端口、布局和未改节点难以稳定复现，变更也无法逐项展示；选择操作批次加结构化变更记录，代价是模型要先 `read_graph` 再构造操作。
- 在工具层自行检查端口、环和可达性：会与引擎校验分叉，漏掉处理器校验；改为引擎整图 `validate`，工具只做能力边界检查。
- 编辑后重置子图或重放全部节点：调度简单，但会重复模型调用和文件写入；改为保留已完成槽位，只允许未执行节点与指向未执行节点的边变化。
- 允许图编辑 Agent 追加任意节点和任意工具：动态执行更灵活，却能从只读角色授予写入、Shell 或新的管理能力；先禁止增改 `module`/`call`/`subgraph`，并限制写入、Shell 与管理授权，代价是运行时不能追加模块调用节点或新的入口出口。

## Consequences

运行时图编辑只能追加或修改未执行节点及其入边；不能增删改入口、出口、用户输入、文件、目录节点，不能增改模块、工作流调用和内联子图节点，也不能删除已完成或运行中的节点。已跳过节点可被移除但不会被重新激活；已完成节点不会因为新连线重跑。反馈边只能在目标节点未执行时增删。图编辑需要 Agent 自身具备对应的写入、Shell 或管理工具；只读 Agent 可以追加只读节点与普通文本/结果节点，但不能借编辑授予自己或后继节点写入、Shell、管理能力。没有 `agentManage` 的 Agent 即使调用 `edit_graph` 也只会得到 `TOOL_UNAVAILABLE`。每次编辑整批成功或整批失败，没有部分生效。另存模块依赖保存帧具备单个入口和至少一个出口，运行时编辑不允许增删端点，因此执行子图在进入运行前就应满足该结构；保存只新增当前模块，不更新任何工作流引用或历史版本。

## Testing

动态执行集成测试（历史用例见 `a092159`）覆盖：图编辑 Agent 追加模板与结果节点后新节点实际执行、已完成节点不重放；形成环、追加模块节点、追加写入 Agent 三种非法编辑整次失败并保留原图；在途运行子图另存为模块后原工作流不变、模块出现在模块库并可被新工作流独立调用运行，终态运行拒绝另存。客户端[运行测试](../../../../packages/client/tests/run.test.ts)、[运行界面测试](../../../../packages/client/tests/runView.test.ts)与[审批渲染测试](../../../../packages/client/tests/approval.test.ts)覆盖子帧收集、变更摘要与执行预览渲染；[工作台契约测试](../../../../tests/integration/workbench-contract.test.ts)覆盖终态只读与拒绝保存模块。
