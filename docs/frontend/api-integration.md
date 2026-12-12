# 前端 API 接入与排障

本文面向统一任务工作区的维护者，说明当前前端如何发出请求、同步运行状态，并将后端业务图显示为执行画布。不覆盖未由当前入口挂载的页面，也不重新定义业务规则或 HTTP 响应结构；用户流程见[项目核心工作流](../core-workflows.md)，完整接口契约见[后端 API 参考](../backend/api.md)。

## 1. 接入入口与刷新边界

[前端入口](../../src/client/app/main.tsx)挂载 [`TasksApp`](../../src/client/features/tasks/TasksApp.tsx)。`TasksApp` 管理当前工作区、任务列表和选中任务；[`model.ts`](../../src/client/features/tasks/model.ts) 集中定义请求方法和响应类型；[`useRun`](../../src/client/features/tasks/useRun.ts) 按 `runId` 同步详情。需求视图消费对话与问题，执行视图消费运行、图和问题。组件不直接访问后端存储。

Bootstrap Icons 的使用与字体加载排障见[前端图标规范](icons.md)。

`request()` 使用同源相对路径 `/api`，编码动态路径段，写请求发送 JSON。成功时读取 JSON，`204` 不读取正文；非成功 HTTP 响应转为带 `status` 的 `ApiError`，优先显示响应中的 `error`。列表请求、目录弹窗请求和运行轮询使用 `AbortController`，在各自的刷新、卸载或运行切换边界取消旧请求；不能据此假定所有写请求都可取消。

任务页的「讨论」「执行画布」「交付」是三个视图，对应需求分析与任务执行两条工作流。从列表打开时，`done` 为真的任务进入交付；独立执行和已进入执行阶段的需求进入执行画布，其他需求进入讨论。独立执行只显示后两个视图。画布和交付共用执行快照，切换标签不创建运行，也不提交未答问题。

「设计讨论」和「规格审查」按 `discussion[].stage` 分开展示，各自按 `pass` 折叠历史，已答问答按顺序归入所在讨论。待答业务问题按问题 ID 自动展开，收起面板或切换任务内标签保留当前输入；换题保存草稿与最终提交仍使用不同接口。单次工具授权独立显示。规格发布后，本轮设计小结与审查结论优先显示，过程记录可展开。用户打开规格面板时，前端请求 `GET /api/runs/:id/spec`，可切换 Markdown 预览与源文；读取失败时保留路径和重试入口，不以讨论草稿替代发布版本。已交接的任务可通过执行快照查看当时使用的规格，即使原目录已移动。

侧栏支持按任务标题或工作区路径在本地搜索，搜索时展开匹配的已完成项。列表和详情是两条独立的刷新链路。列表通过 `reload()` 重新请求 `GET /api/tasks`，由创建、删除、启动以及详情状态变化等触发；列表本身不轮询。详情的 `refresh()` 只重读对应 `runId` 的快照，答题、审批等操作不会直接把 POST 响应拼进快照。

`GET /api/tasks` 不提供时间戳。当前浏览器创建的任务按 `weave-created/<runId>` 在 `localStorage` 记录创建时间，删除成功时移除。侧栏按分钟更新相对时间，没有本地记录时显示状态。该时间不参与排序、分组或运行判断。

## 2. 从工作区到执行运行

| 界面动作 | 请求与标识 | 前端如何使用结果 |
|---|---|---|
| 打开目录选择器或进入子目录 | `GET /api/workspaces/directories?path=…`；初次打开传空路径 | [`WorkspaceDialog`](../../src/client/features/tasks/WorkspaceDialog.tsx) 使用 `path`、`parentPath`、`directories` 渲染后端服务账号可浏览的目录，不读取浏览器本机文件系统。默认隐藏点号开头的目录，搜索和显示隐藏目录仅过滤当前层级。读取失败保留上一次成功的列表。 |
| 选择当前目录 | `POST /api/workspaces`，提交 `{path}` | 成功后用响应中的 `workspaceId`、`path`、`gitReady` 更新绑定；当前绑定保存在 `sessionStorage`，失败不替换原绑定。 |
| 打开页面或刷新列表 | `GET /api/tasks` | `TasksApp` 按 `workspacePath` 分组，组内将 `done` 为真的任务收进「已完成」，以行的 `runId` 和 `kind` 打开相应详情；选中一个工作区并不会给列表请求添加工作区过滤。 |
| 从一句需求创建任务 | `POST /api/runs`，提交 `workspaceId`、`kind: 'analysis'` 和 `input: {text, autoExecute: false}` | 选中返回的需求 `runId`，启动需求详情读取，并刷新列表。 |
| 删除任务 | `DELETE /api/tasks/:id`，使用任务行的 `runId` | 成功后取消在途列表请求、移除该行，如有必要清空当前选择，再重新读取列表。 |
| 查看需求、答题或保存草稿 | 详情读取 `GET /api/runs/:id` 及 §3.1 所列接口；写入用 `POST /api/runs/:id/questions/:qid/answer` 或 `/draft`（同一前缀） | [`RequirementsStage`](../../src/client/features/tasks/RequirementsStage.tsx) 根据 `run.conversation` 和待处理问题显示讨论；写请求使用问题的 `runId` 和 `id`，分别提交 `{answer}` 或草稿对象，成功后刷新需求快照。 |
| 将已发布规格直接交接给执行 | `POST /api/runs/:id/handoff`，此处 `:id` 是需求 `runId` | 响应须为 `status: 'started'` 且有 `runId` 才切到执行视图；打开已有任务时，可从需求详情的 `handoff.runId` 找回执行 ID。执行快照以子运行 ID 读取，不复用需求 ID。 |
| 从已有 Markdown 规格开始 | `POST /api/workspaces/:ws/specs`，提交 `{markdown}`，然后使用返回的 `specRef` 生成图（见[图版本](../backend/api.md#3-图版本)） | [`WorkflowEditor`](../../src/client/features/tasks/WorkflowEditor.tsx) 接收粘贴或从文件读取的正文，使用 `specRef.specId` 和 `specRef.version` 关联后续图版本；导入或生成图都不等于启动运行。 |

讨论记录中的发言、解释、小结和已答问答通过 `MarkdownText` 渲染 Markdown，支持标题、强调、列表、引用、代码块及 GFM 表格。历史折叠区使用相同渲染方式；表格和代码块在消息内横向滚动。正文仍以文本存储和传输，原始 HTML 不执行，图片仅显示替代文字，链接采用默认安全协议过滤并在新标签打开。用户最初输入的目标仍按原文显示。

## 3. 运行同步与执行画布

### 3.1 快照怎样更新

`useRun(id)` 有运行 ID 即开始读取；需求详情一旦拿到执行 ID，即使仍显示「需求与讨论」，也可以读取执行快照。每轮并发读取 `GET /api/runs/:id`、`GET /api/runs/:id/graph`、`GET /api/runs/:id/questions`，再读一次运行。两次运行与图的 `revision` 均相同，才接受 `{run, graph, questions}`。这是客户端对运行与图的版本检查，不是服务端原子快照；问题响应没有参与修订比对。

| 结果 | 刷新行为 |
|---|---|
| 一致，且运行处于 `running` 或 `waiting` | 约 1.2 秒后继续轮询；如果同一运行的 `revision`、实例 ID 序列、问题 ID 序列及三个结果映射（`taskResults`、`mergeResults`、`reviewResults`）都没变，复用旧快照。只有问题内容变化、没有触发这些比较项变化时，不会替换快照。 |
| 运行与图修订不一致 | 保留旧快照，约 120 毫秒后重试。 |
| 读取失败 | 保留同一运行的旧快照并记录错误，约 2.5 秒后重试；`404` 停止自动重试。 |
| 一致，且运行不再活跃 | 停止常规轮询；显式 `refresh()` 仍能重读。刷新不会并发启动第二轮轮询：已有请求时，等该轮结束后立即再读。 |

更换 `runId` 或卸载时取消旧请求并清除定时器；组件只使用归属当前 `runId` 的快照。这里使用 HTTP 轮询，不依赖 WebSocket、SSE 或日志接口刷新画布。

### 3.2 业务图怎样变成 React Flow

[`RunService.graphView()`](../../src/server/application/run-service.ts) 从 `run.graph` 取节点、边和 Agent，把当前节点状态合入 `nodes`，并附上 `instances`、`rounds`、`positions`、`graphVersion` 和 `revision`。这些是业务数据，边使用 `from` / `to`；后端不返回 React Flow 的渲染对象。

[`ExecutionStage.build()`](../../src/client/features/tasks/ExecutionStage.tsx) 将同一份快照投影成所选轮次的画布。运行视图从编排器开始，用 `rounds[轮次]` 筛选执行任务，没有该轮记录时才用该轮实例推断，不回退到其他轮次的任务。有本轮执行任务时，图中存在的汇总、审查和交付节点也纳入视图。切换轮次使用现有快照，不单独请求某一轮的图。

执行视图可在画布与节点列表间切换，宽度不超过 700px 时默认使用列表。两种视图共用轮次、节点结果和报告；选择「编辑执行图」进入首轮草稿，新增、删除和连接操作仅在草稿中提供。

运行画布与草稿编辑器共用 [`CanvasControls`](../../src/client/features/tasks/CanvasControls.tsx)。运行画布右下角横向排列「放大」「缩小」，顶部工具栏提供「适应全图」和「100%」；「100%」定位选中节点、活动节点或首个节点。草稿编辑器左下角纵向排列「放大」「缩小」「适应全图」。两处在达到缩放上限或下限时禁用对应按钮。

执行画布用 Web Worker 中的 ELK Layered 按可见的正向依赖从上到下排布节点和正交连线。布局按节点尺寸和正向拓扑复用；状态轮询和选中操作不改变布局。返工线不参与计算，从右侧绕行。手动位置改变后，画布按实际卡片位置重新走线。布局计算失败时，有坐标的卡片保持原位，缺失坐标的卡片按依赖深度分层放置。

草稿优先使用自己的坐标。运行视图依次使用当前浏览器保存的本轮坐标、首轮图版本坐标和自动布局。拖动松手或点击「自动排布」后，运行视图按工作区、运行和轮次将坐标写入 `localStorage`，刷新或重新打开时恢复，不跨设备同步，不更改图版本，也不带入编辑草稿。草稿的「自动排布」只更新可见节点的坐标，仍需显式保存。「适应全图」只调整视口。

卡片标题和描述来自 Agent 或节点，状态结合所选轮次、实例、节点状态和本轮审查结果，待处理数量来自当前轮次关联的问题，不是直接把 `node.state` 显示成文本。

前端把节点转换成 `card`，把边转换成带 `source` / `target` 的 `routed` 边，只保留两端都在画布上的连线。运行视图按所选轮次补齐阶段连线，包括从独立审查回到编排器的「返工」线，因此画布上的节点和边不必与原始 JSON 一一对应。React Flow 通过 `defaultNodes` 初始化节点，通过 `edges` 接收计算后的连线；[`CanvasNodes`](../../src/client/features/tasks/CanvasNodes.tsx) 用 `setNodes` 同步后续节点变化，并保留正在拖动的节点位置。切换轮次或从仅显示编排器展开为完整路径时，重新挂载画布并适应全图。

### 3.3 执行期间的操作与结果

| 界面 | 依赖的数据与写入 |
|---|---|
| 首次空提交确认 | [`ExecutionBaselinePrompt`](../../src/client/features/tasks/ExecutionBaselinePrompt.tsx) 从活跃执行的 `questions` 找到 ID 为 `<runId>/git-baseline/empty-commit` 的 `business` 问题；用 `/questions/:qid/answer` 提交「同意」或「拒绝」。提交结束后刷新执行快照，「稍后处理」只收起弹窗。 |
| 执行提问 | 执行页头下方显示活跃运行中其余未答的 `business` 问题，不依赖画布、所选轮次或交付视图。复用需求答题组件及 `/questions/:qid/draft`、`/questions/:qid/answer`，提交成功后刷新执行快照。 |
| 工具审批 | 执行详情从 `questions` 中取 `kind: 'tool_approval'`，用同一答复接口提交 `{answer: {allow}}`，成功后重读执行快照。开启自动审批后，页面自动批准该运行的工具请求；开关按运行保存在 `sessionStorage` 中。 |
| 取消或继续 | `POST /api/runs/:id/cancel` 或 `/resume`；执行页根据活跃状态和 `run.canResume` 显示相应操作。`run.resumeRequiresConfirmation: true` 时，弹出重发及可能重复计费的提示，确认后才请求 `/resume`；取消提示不发请求。成功后重读当前运行，收到 `409` 时也刷新运行状态。需求页对需求 ID 调用对应接口。 |
| 节点执行结果 | 执行画布中选择执行 Agent 节点，「节点说明」按所选轮次与节点 ID 读取 `graph.taskResults`。完整 Git 哈希、执行摘要、按原顺序列出的任务验收条件与原有任务说明分开显示；没有记录时显示「暂无已确认的执行结果」。验收条件不是通过状态，是否通过以独立审查为准。草稿和其他类型节点不显示这个区块。 |
| 节点汇总与审查结果 | 选择代码汇总者或独立代码审查者时，侧栏分别从 `graph.mergeResults` 和 `graph.reviewResults` 读取所选轮次的结果。汇总摘要与完整合入提交一起出现；审查展示完整受审提交、正式结论和逐项验收等详情。缺少该轮记录时显示对应占位，不使用运行级审查结论填充侧栏。 |
| 交付结果 | 不另外请求结果接口。`run.status === 'completed'` 且 `run.phase === 'delivered'` 时显示交付内容，使用快照中的 `review`、`specRef` 和 `mergedCommit` 等字段。 |

审查节点优先用 `graph.reviewResults[round]` 判断所选轮次的审查状态，并用它显示已保存的逐项结果。节点内的详细报告使用会话缓存 `reviews[round]`；该缓存从轮询返回的 `run.review` 收集，不能还原未观察到的历史命令记录。交付页直接读取 `run.review`。详细报告和交付页共同使用 [`ReviewReport`](../../src/client/features/tasks/ReviewReport.tsx)。逐项验收和测试命令分组展示，有失败或未确认记录时默认展开对应组。报告展示受审提交、逐项验收条件与证据、测试命令与实际退出码、阻塞问题及全部非阻塞建议。只有明确的 `passed` 判定显示审查通过；缺少报告、命令记录或判定时明确标注未记录或未知，不补造通过结果。无测试时保留 `noTestsReason` 的说明。原始命令输出不在该面板展开，详细诊断仍按后端日志边界读取。

## 4. 编辑图与启动新运行

运行图用 `runId` 读取，携带运行节点状态；可保存的图版本用 `workspaceId` 和 `graphVersion` 定位，用于启动执行。编辑器通过 `POST /api/workspaces/:ws/workflows` 提交 `{specRef}` 取得 `diagram`、`positions` 和版本标识；重新读取使用 `GET /api/workspaces/:ws/graph-versions/:id?specId=…&specVersion=…`。这里的 `:id` 是 `graphVersion`，不是 `runId`。

| 标识 | 用途 |
|---|---|
| `graphVersion` | 标识图版本；用于恢复已保存的图或指定新运行的执行图。 |
| 运行 `revision`（数字） | 对齐运行与运行图；从运行画布首次另存时，以 `sourceRunId` 和该运行图的 `revision` 作为保存基线。 |
| 图版本 `revision`（字符串） | 图版本的内容摘要。继续编辑已生成或已保存的版本时，连同 `workspaceId`、`sourceVersion` 作为保存基线；启动时作为 `graphRevision` 提交。 |

修改后的草稿通过 `POST /api/graph-versions` 提交业务节点、边、Agent、轮次限制和坐标，并附上对应基线。保存成功后前端使用返回的版本更新草稿，记录可恢复的版本引用；再次使用未修改的已保存草稿可以复用版本。保存不会改写当前运行。从运行图复制的草稿若尚未另存而原图结构已变化，前端拒绝保存；后端返回 `409` 时，按提示重新读取运行或保存版本后再核对基线。

从需求编辑器启动时，向需求的 `/handoff` 提交 `graphVersion` 和 `graphRevision`；从导入规格的编辑器启动、或从执行画布用草稿启动新运行时，调用 `POST /api/runs`，传 `kind: 'execution'`、`workspaceId`、`input: {specRef}` 和两个图版本字段。随后用返回的执行 `runId` 读取新快照。

## 5. 按现象排障

执行画布右侧提供“节点报告”；未选中节点时显示“本轮流程报告”。点击读取或刷新后，前端按游标查询 `GET /api/runs/:id/logs` 直到最后一页，按所选轮次和节点的 `agentId` 精确筛选，按事件顺序显示时间、状态、任务、原因和退出码。节点报告不展示无节点归属的全局错误，这类事件可在本轮流程报告查看。切换运行、轮次或节点会取消旧读取；分页失败显示错误，不把部分结果标为完整。刷新失败保留上次报告并明确标注。

报告使用独立弹窗，显示本地时间并保留原始时间戳，支持在已读记录内搜索节点、事件和命令。报告不自动刷新；等待回答或授权时使用现有执行提问和审批入口。工具完成不等于验收通过，空报告也不表示成功。报告不读取原始模型提示词、原始工具输出或私有恢复快照。

| 现象 | 优先检查 |
|---|---|
| 任务列表没刷新 | 看 `GET /api/tasks` 是否被重新发起，响应中该行的 `runId`、`status`、`done` 是否变化。区分 [`TasksApp.reload()`](../../src/client/features/tasks/TasksApp.tsx) 和详情的 `refresh()`。 |
| 执行页还没有画布 | 先核对交接响应或 `run.handoff.runId`，再用执行 ID 检查 `GET /api/runs/:id/graph` 是否已有 `kind: 'executor'` 的节点。已拿到 ID 不代表已经完成编排；读取失败时空画布也会显示错误。见 [`ExecutionStage`](../../src/client/features/tasks/ExecutionStage.tsx)。 |
| 画布保留旧状态 | 对照两次运行响应与图的 `revision`，检查读取错误、终态和 `404`；若只改了同 ID 的实例或问题内容，检查是否命中快照复用。见 [`useRun`](../../src/client/features/tasks/useRun.ts)。 |
| 某个节点或边没出现 | 核对所选轮次、`rounds`、`instances` 及边的两端是否都进入可见集合；再区分正在查看的运行图与草稿。见 [`ExecutionStage.build()`](../../src/client/features/tasks/ExecutionStage.tsx) 和 [`visibleLinks()`](../../src/client/features/tasks/model.ts)。 |
| 保存后当前运行没有变化 | 这是预期行为。检查 `POST /api/graph-versions` 返回的新 `graphVersion` 和 `revision`；要看到新版本的运行结果，从该草稿启动并核对返回的新执行 `runId`。见 [`WorkflowEditor`](../../src/client/features/tasks/WorkflowEditor.tsx) 和 [`ExecutionStage`](../../src/client/features/tasks/ExecutionStage.tsx)。 |

快照复用按完整公开内容比较；即使运行修订和问题 ID 未改变，草稿、节点详情及证据更新也会被采用。验收报告遇到不符合字段类型的记录时提示无效字段，并仅展示有效内容。
