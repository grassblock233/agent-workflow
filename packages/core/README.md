---
description: "组装本机应用服务，提供资源版本、运行命令、REST 接口和事件订阅。"
kind: "package-reference"
---

# @weave/core

## 概述

本地应用的组合入口。`new Service(options)` 组装工程目录、工作区、版本库、SQLite、运行调度、实例与工具。`createHttp(service)` 返回 Express 应用。服务启动后调用 `recover()`，关闭时等待 `close()`。公开类型从 `@weave/core/public` 仅作类型导入。参考[集成用例](../../tests/integration/service.test.ts)和[工程测试](tests/projects.test.ts)。

## 目录

- [使用本包](#使用本包)
- [运行与恢复](#运行与恢复)
- [本机 API](#本机-api)
- [内置目录](#内置目录)
- [规格和交付](#规格和交付)
- [受审交付](#受审交付)
- [自动交接与公开快照](#自动交接与公开快照)
- [命令边界](#命令边界)
- [命令失败](#命令失败)
- [角色与授权](#角色与授权)
- [正常关闭和意外中断](#正常关闭和意外中断)
- [终态和历史子图补证](#终态和历史子图补证)

## 使用本包

```ts
import { createHttp, Service } from '@weave/core';

const service = new Service({ filename: ':memory:' });
try {
  service.recover();
  createHttp(service);
  console.log(service.db.runs()); // 新内存库的运行列表为空
} finally {
  await service.close();
}
```

这个示例只创建内存服务和 HTTP 应用，不监听端口。完整的配置、模板装载和监听顺序见[服务入口](../../apps/server/src/index.ts)。在宿主中使用时，数据库和事件订阅由同一进程持有，浏览器离线不会暂停运行。

## 工程目录与工程 API

`Service` 在构造时创建 `Projects` 和 `LocalState`。`options.stateDir` 指定最近列表与凭据所在目录；省略时只在内存中保存，不写真实目录。`options.templates` 同时提供角色、内置工作流和 `templates/projects/` 下的工程模板。`Projects` 管理 `.weave/` 中的工程清单、当前工作流与版本化角色、运行镜像、模板复制和目录迁移；`LocalState` 管理 `recent.json` 与权限为 `0600` 的 `credentials.json`。工程文件格式与迁移规则见[工程与欢迎页](../../docs/guides/projects.md)。

每个工程以自身 ID 作为本机 `workspaces` 记录 ID，记录目录与工具授权。工程资源不进入 SQLite 资源表；`projects.catalog(projectId)` 把本机 providers、models、工作区、全局角色与工程文件中的工作流、角色合并成一次运行专用的目录，工程文件中的同 ID 资源优先。`startProject(projectId, {workflowId, version?, inputs, title?})` 在启动前用 `runInputs` 汇总顶层入口端口与 `input`、`file`、`directory` 节点，`prepareRun` 校验并注入本次输入节点值，`applyAttachments` 解析文件/目录路径并核对存在性、类型、读取权限与工作区授权，随后把核对后的真实路径写入运行副本和表单值，再以固定版本的图启动运行。原图和默认值不改；`startInputs` 保存表单实际值。`validateProject(projectId, graph, mode)` 在 `mode: 'run'` 时执行完整校验，在 `'draft'` 时允许缺少必填连接和不可达节点；保存工程工作流使用 draft，启动运行使用完整校验。

工程路由由 `projectRoutes` 挂载，位于旧版命令路由之前。请求会话、CSRF、幂等键与错误格式沿用[本机 API](#本机-api)。主要路由如下：

| 接口 | 约定 |
| --- | --- |
| `GET /project-templates` | 工程模板摘要：工作流、角色与运行前提 |
| `GET /projects/recent`、`DELETE /projects/recent/:id` | 最近工程，删除记录不删除目录 |
| `POST /projects`、`POST /projects/open` | 创建或打开工程。`open` 支持 `saveAs` 处理复制件 |
| `GET /projects/:id`、`PUT /projects/:id`、`POST /projects/:id/close` | 工程信息、名称与默认模型、关闭 |
| `GET /projects/:id/move-preview`、`POST /projects/:id/move` | 目录迁移预览与执行 |
| `GET/POST /projects/:id/workflows`、`GET/PUT/DELETE /projects/:id/workflows/:id` | 当前工作流与布局 |
| `GET /projects/:id/workflows/:id/form` | 运行表单字段，包含入口端口与公开输入节点 |
| `POST /projects/:id/validate` | 整图校验；保存时由服务端做 draft 校验；传 `workflowId` 且 `mode:'run'` 时检查调用环 |
| `GET/POST/PUT/DELETE /projects/:id/agents[/:id]` | 工程角色定义与版本 |
| `POST /projects/:id/agents/test` | 用当前定义或已保存角色试运行，返回工具、回复、命名输出与缺项；不写运行记录 |
| `GET/POST/PUT/DELETE /projects/:id/modules[/:id]` | 工程模块图与版本；新模块需要包含入口/出口的有效图，公开端口由 `endpoints` 推导 |
| `GET /projects/:id/library/agents` | 合并工程、全局与内置角色，返回作用域、版本、引用位置和最新定义 |
| `POST /projects/:id/library/agents/import`、`publish` | 从内置/全局复制到工程，或把工程角色发布到全局；处理 id、名称与版本冲突 |
| `GET /projects/:id/library/agents/:id/references`、`POST .../remove` | 查看引用；被引用时要求替换角色或取消，替换后覆盖保存工作流 |
| `GET /projects/:id/library/modules` | 内置与工程模块及工作流引用位置 |
| `GET/PUT /projects/:id/contexts[/:id]` | 上下文池配置与资源版本；`PUT` 可 upsert，缺 `entries` 时保留现有条目 |
| `POST /projects/:id/contexts/:id/entries`、`PUT/DELETE .../entries/:entryId` | 追加、带版本更新、删除上下文条目；同 `key` 幂等，版本不符 `VERSION_CONFLICT` |
| `GET /projects/:id/contexts/:id/preview`、`POST .../clear`、`POST .../compress` | 容量/Token 预览；确认并匹配作用域后清空；显式压缩并返回告警或摘要 |
| `POST /providers/:id/test` | 向供应商发送一次最小模型请求并分类返回地址、认证、模型或能力问题 |
| `GET /projects/:id/runs`、`POST /projects/:id/runs` | 工程运行列表与启动 |
| `GET /projects/:id/runs/:runId`、`GET .../trace`、`DELETE .../:runId` | 快照、报告与历史删除；无本机数据库记录时读取 `.weave/runs/` |
| `POST /projects/:id/runs/:runId/save-module` | 把根图或带子帧的节点槽当前图另存为工程模块，原工作流不变 |
| `POST /projects/:id/runs/:runId/rerun-preview`、`POST .../rerun` | 局部重跑或单节点试跑的预览与执行；新运行带 `rerunOf` 来源，原运行不变 |

运行检查点提交后，服务把最新 Job 与摘要写入 `.weave/runs/<runId>.json`；镜像写入失败只记日志，不中断运行。工程运行沿用 `/runs/:id/events`、运行控制和交互回答路由。`Service.start` 与 `validate` 仍接受显式目录参数，旧版工作区和模板接口保持原有行为。

### 资源库与连接测试

工程角色保存在 `.weave/agents/`，全局与内置角色保存在本机 `agent-templates`。`projects.libraryAgents` 同时返回两类条目：工程与全局同 id 时两者都列出，引用位置归实际生效的工程副本；`import` 复制时接受 `targetId` 与 `name` 用于解决 id 或同名冲突，`publish` 以 `expectedVersion` 区分新建与追加版本，内置资源只读。删除工程角色前先查看引用；`remove` 没有替换角色时拒绝被引用的删除，带替换角色时更新并保存每个受影响工作流的引用。`ProjectInfo.missing` 每次读取都重新计算角色、模型、凭据、模块和模型工具能力等问题；保存工作流时依赖缺失允许作为草稿保存，运行前严格校验。

`POST /providers/:id/test` 接收 `modelId` 或候选 `model`。缺少凭据时不发送请求并返回 `requestSent:false`；有 fixture 客户端时优先检查凭据，凭据存在才使用 fixture 或真实客户端，请求只发送一条 `ping`，输出上限取 128 与模型 `maxOutput` 中的较小值。失败码分为 `AUTH_FAILED`、`MODEL_OR_ADDRESS_NOT_FOUND`、`ADDRESS_UNREACHABLE`、`CAPABILITY_MISMATCH` 与 `PROVIDER_ERROR`；响应、日志和错误详情不包含上游错误正文或凭据。

### Agent 定义、节点端口与试运行

`AgentDefinition` 可声明 `inputs`（外部输入）、`outputs`（命名输出）、`contexts`（上下文接口）、`agentManage`（成员管理）和 `graphEdit`（子图编辑）。Agent 节点端口由当前角色定义推导：有自定义输入时不再提供默认 `task` 输入，否则使用 `{task: 'String'}`；上下文接口追加为 `Context?`。有自定义输出时输出为 `text` 加各命名输出，否则保留 `{text, data}`。默认 `task` 和自定义必填输入在缺少值时由 `agentTask` 报 `MISSING_REQUIRED_INPUT`；多个输入以 `task` 为主任务，其余输入以 JSON 附在任务末尾。

Agent 通过结束工具 `finish_task({outputs})` 提交命名输出；`outputs` 的键必须已声明，未提交的必填输出由节点输出校验报 `MISSING_REQUIRED_OUTPUT`。`Service.testAgent(projectId, {definition?, agentId?, version?, inputs?})` 使用独立实例和真实工具授权试运行：definition 优先于保存角色；模型优先取角色模型，否则取工程默认模型，再取本机 `default`。试运行按当前工程 grants 判定工具；需要审批的调用不自动批准，用户提问与核对不等待，均以工具错误返回模型。试运行不创建 Run/Job、不写 `.weave/runs`，文件与已允许的 Shell 仍产生真实效果；结束后关闭 Shell 进程。

### 画布记忆池

`memory` 节点保存名称、可选用途以及条数和字符上限，默认 20 条和 5,000 个 Unicode 码点。运行按 Job、帧与节点定位池。新运行的池从空开始，同一运行的暂停、恢复与重试保留池。容量按脱敏后的正文计数，任一上限超出时从最早写入的条目开始逐条淘汰。超过字符上限的单条写入返回 `MEMORY_ENTRY_TOO_LARGE`，池内容保持原样。

Agent 按连线授权获得 `memory_read` 或 `memory_write`。当相应操作只有一个可选池时可省略 `pool`，多个池时必填。读取使用可选 `limit` 取最近条目并按写入顺序返回。显式指定未知或越权池返回 `FORBIDDEN`。工具写入回执在检查点中随池同步保存，条目被淘汰后，重放原调用仍返回原回执。角色工具配置、普通工具节点和模型发起的图编辑无法授予记忆权限。

### 上下文池与共享记忆

`context` 节点无输入，输出 `read`（`ContextRead`）、`write`（`ContextWrite`）和 `readwrite`（`ContextReadWrite`）三个访问引用 `{pool, access, scope}`。Agent 定义的 `contexts` 端口按访问权生成 `ContextRead?`/`ContextWrite?`/`ContextReadWrite?`；`contextGrants` 取接口声明与引用权限的交集。未连接的接口不参与运行。

池配置与持久条目保存在 `.weave/contexts/<poolId>.json`（`ProjectContext`）：默认 `scope: 'run'`、`capacity: 4000`、`rules: {read: 'each', write: ['user_input', 'final_reply']}`。保存工作流时扫描含子图的 `context` 节点，按节点配置创建缺失资源、绑定工作流范围，已有配置不覆盖。`project|workflow` 范围条目持久化；`run|subgraph` 条目保存在 `Job.contexts`，新运行或新子图重置。`snapshot.contexts` 是运行快照副本，`snapshot.contextInjections` 记录每个请求实际注入的上下文内容与估算输入。

Agent 运行前，`beforePrepare` 按池的读取规则注入：`first` 只在首个业务请求前注入已有条目；`each` 后续请求继续注入新增或更新版本的条目（按 `invocationId + entryId + version` 去重）；`manual` 不注入。上下文工具按接口权限暴露：`context_search`/`context_read` 需要读权限，`context_add`/`context_update`/`context_delete` 需要写权限；只写接口没有搜索/读取工具，跨接口越权返回 `FORBIDDEN`。自动写入按 `rules.write` 记录用户输入、最终/中间回复、工具调用与结果，使用稳定键去重，等待恢复不重复。工具与自动写入都不触发图调度。

条目按字符数计容量，pinned 条目在压缩时保留。超容量时保留全部条目并置 `warning=OVER_CAPACITY`；`POST .../compress` 用配置的压缩模型和提示词把未固定条目压缩成一条 `summary` 条目，成功清除告警，失败保留原文并置 `warning=COMPRESSION_FAILED`。手动清空要求 `confirm: true` 且 `scope` 与池范围一致，确认后移除全部条目。API、注入、工具结果和快照输出都过滤已登记凭据。

模块或子流程的非根帧内，`scope: 'run'` 和 `scope: 'subgraph'` 的上下文池使用 `${frameId}:${poolId}` 作为运行内键，使同一模块的多个实例各自持有局部池；根帧的本次运行池按 poolId 共享。`project|workflow` 池和显式传入的上下文引用仍共享工程资源。局部池条目保留在本次 Job 与快照直到运行结束。

### 工程模块与工作流调用

工程模块资源 `ProjectModule` 由 `{name, description?, graph, layout?}` 组成；新模块必须包含一个入口和至少一个出口，公开端口由 `endpoints(graph)` 推导（入口输出为输入、出口输入为输出）。`Projects` 提供模块 CRUD 与全版本历史，`ProjectInfo.moduleHistory` 和 `Catalog.projectModules` 携带模块全部版本；`LibraryModule` 增加 `versions`、`inputs/outputs` 与 `editable`（工程模块可编辑，内置特殊模块只读）。`DELETE` 模块不会自动修改引用工作流。

`module` 节点优先解析工程模块（先于内置特殊模块）：`config` 为 `{name, implementation?, projectModule?, constants?}`，`implementation` 固定版本、缺省最新；端点为模块图 endpoints，执行返回展开子帧并在子帧完成后自动发布结果（`Description.auto`），子流程等待/取消沿用引擎子帧机制。内置模块仍按原处理器和手动 child 管理。旧无 graph 模块可列出/编辑但不能作为节点调用；与内置同名且无有效图时回退内置。

`call` 节点 `config = {workflowId, constants?}`，目标解析自同工程 `projectWorkflows`，使用当前保存的内容；端口与执行同工程模块一样来自目标图 endpoints 并自动展开。`Service.start`（含 `startProject`、handoff、rerun）和带 `workflowId` 的严格 `validateProject` 在启动前调用 `checkWorkflowRecursion`，遍历根图、子图、call 目标与工程模块图，按 `(kind,id,version)` 判环并报 `WORKFLOW_RECURSION <名称 (id)> -> ...`；draft 保存和 draft 校验跳过递归检测。模块可固定旧版。工作流调用的目标删除已连接的端口时由图校验报错。

### 成员管理、动态执行与图编辑

`agentManage` 与 `graphEdit` 是两项独立能力，运行时只在 Agent 正式运行于对应作用域时绑定工具，`Service.testAgent` 不绑定。成员管理工具由 `@weave/tool-agent-manage` 的 `agentTeam` 提供：`list_agents`、`create_agent`、`assign_agent`、`collect_agent`、`stop_agent`、`remove_agent`；图编辑工具为 `read_graph` 与 `edit_graph`。管理状态保存在 `Job.teams`，随运行检查点持久化；作用域键为帧 ID（根帧或普通子帧）、`module:<节点槽 ID>`（模块编排）或 `<父作用域>#<成员 ID>`（成员的嵌套作用域）。成员 ID 是本次运行内全局递增的 `M<n>`，嵌套作用域的 owner 是成员实例。

帧策略 `FramePolicy` 可携带 `members`、`depth`、`templates` 与 `models`，由 `expand` 结果给出并在缺省时继承父帧。成员上限按作用域内非 `released` 成员计数；模板必须属于帧策略或模块 `participants` 白名单；成员模型默认只能是管理者当前模型，`models` 非空时改为该白名单；成员工具受当前工程 grants 约束，写入与 Shell 工具还必须也是管理者自身已具备的工具；临时角色固定为只读工具。模板带 `agentManage` 或 `graphEdit` 时要求嵌套深度至少 1，`graphEdit` 还要求管理者自身具备该能力；默认深度为 0。拒绝原因使用独立错误码：`MEMBER_LIMIT`、`TEMPLATE_FORBIDDEN`、`MODEL_FORBIDDEN`、`TOOL_FORBIDDEN`（`details.reason` 区分 `BEYOND_MANAGER` 与 `PROJECT_GRANT`）、`NESTED_MANAGE_DISABLED`、`CAPABILITY_ESCALATION`、`MEMBER_BUSY`、`RELEASED`、`NO_ASSIGNMENT`、`MEMBER_FORBIDDEN`（`details.reason` 为 `SELF` 或 `CROSS_SCOPE`）与 `MEMBER_NOT_FOUND`。

`assign_agent` 返回 `childInvocation` 等待，同一响应内并行的分派由 `Runtime.agent` 循环并发执行成员调用，按 assignment 结算并把正文与命名输出回填给管理者；成员等待用户回答时等待 ID 沿节点 `waits` 向上传递。暂停恢复沿用成员实例、调用与等待位置，已完成 assignment 不重复调用模型。`stop_agent` 与 `remove_agent` 先标记忙碌 assignment 为 `stopped`、中止成员运行并取消其 invocation，使其挂起的交互失效并唤醒等待该成员的管理者节点；移除再按成员实例创建时的作用域释放实例。成员与 assignment 历史保留在 `Job.teams`。`Runtime.team(scope)`、`Runtime.teams()` 与 `Runtime.validateGraph(graph)` 供业务模块读取成员视图和校验交付图。

图引擎提供 `editGraph(run, frameId, operations, info)`：一次提交 `addNodes`、`updateNodes`、`removeNodes`、`addEdges`、`removeEdges`，只允许修改未执行节点与指向未执行节点的边；操作应用到候选图后执行整图 run 校验，失败时原图与槽位不变，成功后替换帧图、为新增节点建立槽位并记录 `GraphEditRecord` 到 `frame.edits`。`PublicFrame.edits` 与交付暴露变更；端点节点、`module`/`call`/`subgraph` 节点的增改以及超出编辑者自身能力的写入、Shell、管理授权由运行时能力检查拒绝（`ENDPOINT_NODE_FORBIDDEN`、`NODE_EDIT_FORBIDDEN`、`CAPABILITY_ESCALATION`）。`Service.saveRunModule(projectId, runId, {name, description?, nodeInvocationId?})` 读取传入节点槽的子帧当前图（省略时根图），经工程模块创建校验后新增模块资源，不修改原工作流或模板。

`agent-execution` 模块（见 [Workflow Modules](../workflow-modules/docs/agent-execution.md)）在编排阶段以 `module:<槽 ID>` 作用域运行编排 Agent，通过 `deliver_task_document` 与 `deliver_execution_plan` 收集任务文档、总结与可执行子图；模块生成 `ExecutionPreview` 并以 `execution_preview` 交互请求确认，随后以帧策略展开子图，完成后交付总结、文档、最终图、出口输出、成员视图、全部作用域与 `edits`。预览交互与结果字段见[接口参考](../../docs/backend/api.md#12-工程资源库与连接测试)。

### 局部重跑、单节点试跑与运行轨迹

`rerunPreview(projectId, runId, {slotId, only?, inputs?})` 与 `rerunFrom(projectId, runId, {slotId, only?, inputs?, expectedVersion})` 共用规划逻辑：目标只接受根帧节点槽，重置目标及沿所有边可达的后代，`only` 只重置目标并把后代记为 `skipped`。非重置槽必须为终态：`completed`/`skipped` 原样保留（含 slot id、输出与子帧），`failed`/`blocked`/`cancelled` 转为 `skipped`，其余非终态报 `RUN_ACTIVE`。目标输入优先取原槽输入，否则合并常量与已完成上游的数据边（遵循 `when`/`case`），再合并 `inputs` 覆盖并用 `shape`/`checkValues` 校验；缺失必填端口报 `MISSING_INPUT`，类型非法报 `INVALID_INPUTS`。预览还检查根帧输入与可复用槽输出中的 `File`/`Directory` 路径是否可读（`MISSING_FILE`）、重置集合内外部操作是否仍未确认（`UNRESOLVED_OPERATION`，已确认操作列入 `operations.repeated`）、反馈边是否只覆盖部分节点（`FEEDBACK_PARTIAL_RERUN`），并提示工作流版本、工作区路径/设置与授权变化；工作区失效报 `WORKSPACE_REVOKED` 或 `INVALID_DIRECTORY`。规划复用原运行的固定工作流、图与目录，只把工作区条目刷新为当前工程授权，使新节点按当前 grants 执行。

`rerunFrom` 校验 `expectedVersion`（不符返回 409 `VERSION_CONFLICT`），存在阻塞问题时抛出首个 `CODE: message` 且不创建运行。新运行使用新运行 ID 与根槽 ID，`Summary.rerunOf = {runId, slotId, node, label?, only?}`，标题追加“从「节点」重跑”或“试跑「节点」”，`trace` 首条为 `rerun.created`；沿用原运行的 `startInputs`、`handoff`、`shellPolicy` 与固定版本资源，不复制交互、实例、成员作用域、上下文与清理状态（运行/子图池重新初始化），保留槽的子帧与 `past` 保留。原运行在数据库不存在时可从 `.weave/runs` 读取，只接受属于当前工程的运行；格式不兼容报 `INCOMPATIBLE_CHECKPOINT`。模型内部调用不是根帧节点槽，不能单独重跑。预览与执行字段见[接口参考](../../docs/backend/api.md#12-工程资源库与连接测试)，完整取舍见[局部重跑决策](../../.agents/notes/implemented/feature/2026-12-18-run-node-rerun.md)。

工程运行快照路由返回 `{...snapshot, live}`；`GET /projects/:id/runs/:runId/trace` 返回 `{entries, more, next}` 并支持 `after/limit/node/invocation/evidence`，单页最多 500 条，可继续翻页。本机数据库中的运行可继续使用 `/runs/:id/events` 事件流与运行控制接口；只存在于 `.weave/runs` 的历史运行只能读取快照与轨迹，但交付/仓库接口会按已知工程工作区的外部清单定位运行文件，读取受审文件、差异、下载与预览（应用仍遵守当前工作区与 Git 状态检查）。运行视图与调试面板的行为见[运行视图决策](../../.agents/notes/implemented/feature/2026-12-18-run-view-debugging.md)。

## 运行与恢复

`library.publish` 以版本 0 新建资源，服务生成 ID。`start({workflowId, workspaceId, version, inputs})` 固定可访问的目录、图、角色、工具和模型定义，先提交再调度。默认最多 4 个活跃运行、每根 8 个计算节点、全局 4 个模型请求。`idle()` 等待当前可执行工作收尾，等待用户的实例仍保留。

`control` 对整次运行发出暂停、继续或取消。`answer` 使用交互自身修订号，草稿只保存，正式回答登记继续资格。运行快照和事件在同一事务提交，调度以数据库为准。启动检查未终结运行、已保存回答和原调用，校验工作区、模型及检查点格式。写入意图先于文件操作落盘。只有意图时通过实际内容摘要核对，未知状态保留资源占用。

`Runtime` 绑定当前工作目录和实例，处理工具权限、模型请求并发、用户交互与退出通知。宿主可通过 `extensions.modules` 注册业务处理器，`records` 增加端口记录校验器。`options.client` 可注入离线模型。移除扩展后自定义图仍可运行。

## 本机 API

前缀 `/api/v1`。先访问 `GET /session` 获得 HttpOnly 会话 Cookie 和 CSRF 值。变更携带 `X-Weave-CSRF`、`Idempotency-Key` 和 JSON 正文。已有目标带 `expectedVersion`。同键重送需保持原载荷。版本冲突为 409。服务只允许本机来源，不应向公共网络代理。

| 接口 | 约定 |
| --- | --- |
| `GET /node-types` | 返回节点种类、工具定义、模块表单、端口和条件运算符 |
| `GET /directories` | 浏览本机目录。选择目录后另行绑定工作区 |
| `GET /providers`、`/models`、`/workspaces`、`/agent-templates`、`/workflows` | 列当前目录，追加 ID 和可选 version 查指定版本 |
| `POST /{集合}`、`DELETE /{集合}/:id` | 发布 `{value,id?,expectedVersion?}` 或写入删除标记 |
| `PUT /providers/:id/credential`、`/workspaces/:id/grants` | 会话凭据和工作区授权，凭据不入库，不回传原值 |
| `POST /workflows/validate` | 检查 `{graph}` 的嵌套结构、资源引用和端口 |
| `POST /runs`、`GET /runs`、`GET /runs/:id` | 启动、查询历史和快照 |
| `DELETE /runs/:id`、`POST /runs/:id/rerun` | 终态删除与失败重开，资格见快照 `actions` |
| `PUT /runs/:id/shell-policy` | 运行级策略，参数和优先级见 [Shell 授权](../../docs/backend/api.md#9-shell-授权) |
| `GET /workspaces/:id/git`、`POST /workspaces/:id/git` | 查看基线或确认初始化、首次提交，见[仓库接口](../../docs/backend/api.md#10-仓库和受审文件) |
| `POST /runs/:id/pause`、`resume`、`cancel` | 返回已受理状态。最终结果以快照为准 |
| `GET /runs/:id/graph`、`trace`、`events` | 展开图、调用分页和 SSE。trace 可带 node、after 和 limit |
| `PUT /interactions/:id/draft`、`POST /interactions/:id/answer` | 普通问答用 answers，Shell 审批用 decision |
| `GET /runs/:id/operations/:op`、`POST /runs/:id/operations/:op/reconcile` | 查效果和补证。不会重新执行原命令 |

SSE 初次使用 `after`，重连优先 `Last-Event-ID`。持久事件有连续序号，`stream.delta`、`stream.gap`、`artifact.changed`、`workspace.policy` 和 `delivery.changed` 不更新游标。断线重连时要主动查询这些状态。游标越过持久事件高水位时收到 `snapshot.required`。慢连接的处理见[事件补读与背压](#事件补读与背压)。

### 从启动到回答

下图展示同一运行跨越两次浏览器连接的过程。图引擎通过宿主适配器保存进度。用户离开页面期间，服务仍可登记新的待办。

```mermaid
sequenceDiagram
    participant U as 画布
    participant C as 应用服务
    participant W as 图引擎
    participant D as 存储
    U->>C: 提交模板版本、输入和资源绑定
    C->>W: 校验并启动
    W->>D: 保存运行和绑定版本
    C-->>U: 返回运行标识
    W->>D: 保存待回答问题和检查点
    U->>C: 重新连接并查询运行
    C->>D: 查询状态和未答问题
    C-->>U: 返回当前快照
    U->>C: 按交互标识提交回答
    C->>W: 请求恢复对应分支
```

下面的工作流有一个名为 `task` 的文本输入。示例省略同源会话 Cookie。工作区、图版本和待办标识需替换为实际值。

```http
POST /api/v1/runs
Idempotency-Key: start-17
X-Weave-CSRF: <session-csrf>
Content-Type: application/json

{"workflowId":"custom-notes","version":4,"workspaceId":"ws-1","inputs":{"task":"核对标题规则"}}
```

使用返回的 `runId` 读取快照。假设待办 `i-42` 的 `revision` 为 3，问题 `q-1` 提供 `reject-empty` 选项。正式提交时使用新的命令键。

```http
POST /api/v1/interactions/i-42/answer
Idempotency-Key: answer-42-1
X-Weave-CSRF: <session-csrf>
Content-Type: application/json

{"expectedVersion":3,"answers":{"q-1":{"selected":["reject-empty"]}}}
```

同一回答重试时保持原键与载荷。另一个窗口以旧修订号提交不同回答时，重新读取当前待办。暂停时可以保存回答，解除暂停后才继续执行。其他命令的版本来源见[身份与版本](../../docs/backend/api.md#1-身份与版本)。

### 事件补读与背压

```mermaid
sequenceDiagram
    participant U as 浏览器
    participant C as 本地服务
    participant D as 运行存储
    U->>C: 查询运行快照
    C->>D: 同一读视图读取状态及事件高水位
    C-->>U: 待答请求与 lastEventSeq 42
    U->>C: 订阅序号 42 之后的事件
    C-->>U: 补发 43，接续实时通知
    U->>C: 提交回答，携带版本及幂等键
    C->>D: 提交回答、恢复资格和事件
    C-->>U: 44 interaction.answered
```

[事件发送器](src/events.ts)先登记订阅，再读取该运行的持久序号上限。每页最多补读 128 条，随后按顺序消费补读期间排队的通知。已发送的序号会被忽略，持久序号不连续时关闭连接。

连接写入受阻或正在补读时，队列默认最多容纳 512 条通知，总字节上限为 2 MiB。超限时，持久事件导致断开，瞬时通知按调用记录缺口，恢复写入后发送 `stream.gap`。浏览器如何重建视图见[订阅和重连](../../docs/reference/browser-sync.md#3-运行断线与阅读位置)。

## 内置目录

`templates` 指向[模板目录](../../templates/)，服务首次载入时按文件名登记角色和按子目录名登记工作流。内置记录只读，可另存为自定义资源。安装不会覆盖已有版本。模块按调用提供额外工具，普通 Agent 无权选择其他角色的协作工具。

## 规格和交付

`POST /specs/import` 接收 `workspaceId`、`title`、`markdown` 和非空字符串数组 `criteria`，返回固定的 `{id,version}`。`GET /specs?workspaceId=…` 列出可交接设计，`GET /specs/:id?workspaceId=…&version=…` 返回指定快照。运行入口的规格端口接收版本引用，服务从已绑定的工作区读取正文。

`GET /artifacts` 与运行快照展示独立的导出结果。`POST /artifacts/:id/retry` 接收 `expectedVersion` 和 `action`，支持 `retry`、`copy`、`keep` 和仅限冲突状态的 `overwrite`。重试无需模型请求。导出操作的响应只表示受理，可再次获取状态。

## 受审交付

下列相对路径均以 `/api/v1/runs/:id/delivery` 开头。只有已完成的根运行输出包含执行模块正式交付，且通过审查的候选 SHA、基线与仓库身份核验后，才能查看成果。文件读取使用 Git 对象，不依赖临时工作树或当前分支内容。

| 方法与后缀 | 返回内容 |
| --- | --- |
| GET，无后缀 | `DeliveryRepository`，含基线、受审 SHA、变更路径、分支状态和快进限制 |
| `GET /files` | `{sha, files}`，按路径列出类型、大小、可执行标记与对象 ID |
| `GET /file?path=…` | 文件元数据、`sha` 与 `text` |
| `GET /diff` | `{sha, base, patch}`，可用 `path` 限定路径 |
| `GET /download` | 整个提交的 ZIP，指定 `path` 时返回单文件字节 |
| `GET /preview?path=…` | 受限 HTML 响应，见[文件约束](../../docs/backend/api.md#10-仓库和受审文件) |
| `POST /apply` | 确认并尝试快进，见[命令字段与错误](../../docs/backend/api.md#11-应用到当前分支) |

[仓库路由](src/repository-http.ts)对文件、差异和下载直接返回提交中的内容。交付文件不会经过诊断日志脱敏，分享前需自行核对内容。验证用例见[执行和交付](../../tests/integration/execution.test.ts)。

## 自动交接与公开快照

启动参数可加 `handoff: {workflowId, version, output, input}`。源输出和目标输入必须同为必需的 DesignSpec，目标图其余输入必须可选。源运行完成时核对工作区内部版本，创建新运行并记录 `handoff.runId`。两者同事务提交，提交后才派发。引用失效等启动错误保留在 `handoff.error`，源结果可单独查阅。重试 Markdown 导出不触发交接。

`Snapshot.specifications` 来自已完成出口的规格类型端口。`delivery` 还要求结果与执行模块的正式输出一致。`discussion` 只包含公开发言、裁决与审查结果。`GET /runs/:id/trace` 可同时用 `node` 筛选节点调用和 `invocation` 筛选单次角色调用。模型私有续传块从公开结果移除，持久记录和实时预览分别提供。

## 命令边界

| 操作 | 可以改变的状态 | 不能触发的动作 |
| --- | --- | --- |
| 业务问答 | 草稿或正式回答，正式提交后登记恢复资格 | 用草稿推进工作流 |
| [Shell 审批](../tool-shell/README.md) | 当前命令的决定，可选本运行后续命令的授权 | 代答其他已排队命令、越过工作区禁止策略 |
| [模型中断](../agent-node/README.md#模型中断) | 从完整步骤重发，可调整本次调用的输出预留 | 执行半截工具参数、重放已完成工具 |
| 失败重开 | 以保留的输入和当前目录启动新运行 | 跳过未决清理或未核实效果 |
| 计划修订 | 派生新草稿，再按版本确认 | 修改正式版本或批准 Shell |
| 未知效果 | 活跃调用通过待办核对，终态与历史子图只补证据 | 自动重跑原命令 |
| 导出冲突 | 对应导出记录可保留、另存或按版本确认覆盖 | 重跑 Agent、用过期版本覆盖标准路径 |
| [仓库准备与交付](../../docs/backend/api.md#10-仓库和受审文件) | 经确认初始化、首次提交或快进到受审提交 | 自动暂存用户文件、改写分叉历史或推送 |

节点等待子调用时只需显示进度。可执行命令以当前快照和交互修订号为准。资源删除、权限变化或计划被替换后，读取已有回执不会重新执行操作。

## 命令失败

回答、草稿、核对和控制命令在事务内登记内存回滚动作。回执写入失败时，恢复原运行版本、待办和节点状态，保留独立分支正在使用的对象。交接创建使用保存点，目标创建失败不会遗留调度通知或半份运行。事件补读和慢连接测试见[事件用例](tests/events.test.ts)。

## 角色与授权

`library.pinRoles` 为带版本的 Agent 节点补入对应历史定义，递归处理静态子图，已删除角色不能用于新运行。默认模块启用 `strictForms`，表单的 `resource: 'agent-templates'` 字段按目录验证。静态验证不占用模型请求，也不要求会话密钥。配置供应商和模型使用公开字段清单，凭据通过专用接口提供。排队模型请求在真正派发时读取当前凭据，原运行固定的地址或协议变化会中止调用。

## 正常关闭和意外中断

`close()` 停止派发，通知模型请求中断并清理所有活动和待答实例的 Shell。中断回复通过原调用转成交互，重新请求需用户选择。进程退出凭证和工具结果分开登记，恢复可按同一 `process_id` 和已确认的退出记录结算。后台仅有启动成功记录且没有可靠退出凭证时，恢复报告 `BACKGROUND_EXIT_UNKNOWN` 并保留未决操作。服务不按旧 PID 接管或重跑进程。参见[关服测试](../../tests/integration/shutdown.test.ts)。

调度写入失败后，服务阻止该内存实例继续保存并关闭其进程。重启先恢复未决文件路径的锁，再恢复导出和调度。日志中的 `scheduler.error` 指示需要检查存储与最后一次有效快照。

## 终态和历史子图补证

操作的 `canReconcile` 为真时可提交 `{expectedVersion, remark?}`，版本取自操作，说明最多 4096 个字符。Git 核验在事务外只读执行，工作树内的文件须先验证创建登记与当前树身份。命令提交时再比较工作区和操作版本。无法核实时，有说明就追加到 `remarks` 并保留未知状态，空说明返回 `INSUFFICIENT_EVIDENCE`。补证不会唤醒运行，只有核实的文件结果才会在事务成功后释放路径锁。

轨迹可通过 `evidence` 精确筛选包含指定证据引用的请求。每个模型请求记录实例、模型和调用标识。工具条目同时保留 `result` 与实际回填的 `modelContent`。独立工具节点的报告也覆盖反馈历史和已替换的子图。
