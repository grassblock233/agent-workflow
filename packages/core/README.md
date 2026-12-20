---
description: "组装本机应用服务，提供当前资源、运行命令、公开快照、归档与事件源。"
kind: "package-reference"
---

# @weave/core

## 概述

受审查询按运行和 `deliveryId` 选择[交付记录](../../docs/backend/api.md#10-仓库和受审文件)，多项时必须明确选择。

文本图按展开后的调用路径检查技能和 MCP。手动技能选择绑定本次运行的节点路径。

本地应用的组合入口。`new Service(options)` 组装工程目录、工作区、当前资源、SQLite、运行调度、工程终端与宿主适配；节点执行环境由 [@weave/runtime](../runtime/README.md) 提供，交互终端由 [@weave/terminal](../terminal/README.md) 提供。服务启动后调用 `recover()`，关闭时等待 `close()`。HTTP 应用、REST 路由与 SSE 传输由 [@weave/http](../http/README.md) 提供；Core 提供查询、命令、错误分类与事件源，不依赖 Express。公开类型由 [Contracts](../contracts/README.md) 定义，`@weave/core/public` 在兼容期转发这些类型并保留四个格式常量的值导出。参考[集成用例](../../tests/integration/service.test.ts)和[工程测试](tests/projects.test.ts)。

## 目录

- [使用本包](#使用本包)
- [运行与恢复](#运行与恢复)
- [本机 API](#本机-api)
- [内置目录](#内置目录)
- [规格和交付](#规格和交付)
- [受审交付](#受审交付)
- [启动资格与公开快照](#启动资格与公开快照)
- [命令边界](#命令边界)
- [命令失败](#命令失败)
- [角色与授权](#角色与授权)
- [正常关闭和意外中断](#正常关闭和意外中断)
- [终态和历史子图补证](#终态和历史子图补证)

## 使用本包

```ts
import { Service } from '@weave/core';

const service = new Service({ filename: ':memory:' });
try {
  service.recover();
  console.log(service.runSummaries()); // 新内存库的运行列表为空
} finally {
  await service.close();
}
```

这个示例只创建并恢复内存服务，不监听端口，也不需要 HTTP。需要本机接口时使用 [@weave/http](../http/README.md) 的 `createHttp(service)` 创建应用，完整配置、模板装载和监听顺序见[服务工厂](../../apps/server/src/factory.ts)，环境变量与开发、生产入口见 [Web 入口](../../apps/server/src/index.ts)。在宿主中使用时，数据库和事件源由同一进程持有，浏览器离线不会暂停运行。

## 工程目录与工程 API

`Service` 在构造时创建 `Projects` 和 `LocalState`，二者由 [@weave/projects](../projects/README.md) 提供。`options.stateDir` 指定最近列表与凭据所在目录；省略时只在内存中保存，不写真实目录。`options.templates` 同时提供角色、内置工作流和 `templates/projects/` 下的工程模板。`Projects` 管理 `.weave/` 中的工程清单、当前工作流/角色/模块、公开运行镜像、模板复制和目录迁移；`LocalState` 管理 `recent.json` 与权限为 `0600` 的 `credentials.json`。运行快照、轨迹与删除由 `Service.projectRunView`、`projectRunTrace` 与 `removeProjectRun` 汇总实时记录和镜像文件。业务资源每个身份只保留当前定义，旧版本、模板升级与按版本选择已退出；规则见[单份资源与引用](../../docs/backend/resources.md)。工程文件格式与迁移规则见[工程与欢迎页](../../docs/guides/projects.md)。

`options.leases` 可注入 [@weave/projects](../projects/README.md#跨进程工程锁) 的 `ProjectLeaseRegistry`，省略时每个 `Service` 创建自己的注册表。启动工程运行前，`startProject` 与 `start` 在项目路径上取得运行引用；运行引用在终态检查点、镜像写入与归档释放后释放，等待审批、系统暂停或仍有未核对外部操作时保留。关闭页面只释放该页面的编辑引用，不释放运行引用；`close()` 在活动任务、终端会话、文档导出和仓库写入收尾后释放本进程持有的全部工程锁。工程资源写入、运行镜像、文档导出、Git 初始化与交付应用都通过同一锁检查，项目被其他进程占用时返回 409 `PROJECT_BUSY`。

恢复由 `recover()` 按工程先解析需要写入的工程并取得恢复引用，再恢复文档、未知文件操作和非终态运行；文档恢复按工程过滤，原文件操作锁与工程锁互不替代。被占用、路径失效或清单不匹配的工程进入本机待处理列表，`recoveryPending()` 返回原因与路径，`retryRecovery(projectId?)` 在解除后重新校验工程身份、当前资源与待核对操作并只恢复尚未处理的运行；待处理期间不调度、不写镜像、不改写任务状态。没有清单的旧版本地工作区走单独兼容路径，不绕过已识别工程的锁。

[文本图](../../docs/backend/modules.md#4-文本图边界)使用 `await service.startProject(projectId, { workflowId })`，本地输入与入口默认值从保存的定义读取。运行时解析工程内调用并冻结各个子帧。该入口不接受 `inputs`。

每个工程以自身 ID 作为本机 `workspaces` 记录 ID，记录目录与工具授权。工程资源不进入 SQLite 资源表；`projects.catalog(projectId)` 把本机 providers、models、工作区、全局角色与工程文件中的工作流、角色、模块合并成一次运行专用的目录，工程文件中的同 ID 资源优先。带表单工作流的 `await service.startProject(projectId, {workflowId, inputs, title?})` 在启动前用 `runInputs` 汇总顶层入口端口与 `input`、`file`、`directory` 节点，`prepareRun` 校验并注入本次输入节点值，`applyAttachments` 解析文件/目录路径并核对存在性、类型、读取权限与工作区授权，随后把核对后的真实路径写入运行副本和表单值，再以启动时绑定的图和内容启动运行；请求携带旧 `version` 返回 `INVALID_VERSION`。同一工作流已有活动根运行时再次启动返回该运行，不重复创建。原图和默认值不改；`startInputs` 保存表单实际值。`validateProject(projectId, graph, mode)` 在 `mode: 'run'` 时执行完整校验，在 `'draft'` 时允许缺少必填连接和不可达节点；保存工程工作流使用 draft，启动运行使用完整校验。

工程路由、仓库路由与旧版命令路由由 [@weave/http](../http/README.md#工程与仓库路由) 挂载；请求会话、CSRF、幂等键与错误格式见[本机 API](../http/README.md#本机-api)，错误分类与脱敏由本包的 `describeError` 提供。

运行检查点提交后，服务按保存顺序将公开快照与摘要写入 `.weave/runs/<runId>.json`；公开镜像只保留可阅读内容，私有实例上下文、完整技能副本与恢复材料在归档确认后释放。镜像写入失败只记日志，不中断运行，并保留归档所需材料待重试。工程运行沿用 `/runs/:id/events` 与交互回答路由。`Service.start` 与 `validate` 仍接受显式目录参数，旧版工作区和模板接口保持原有行为。

### 资源库与连接测试

工程角色保存在 `.weave/agents/`，全局与内置角色保存在本机 `agent-templates`。`projects.libraryAgents` 同时返回各类条目：工程与全局同 id 时两者都列出，引用位置归实际生效的工程副本；条目的 `version` 是当前正文的内部并发校验值，不提供历史列表、可用版本或按号读取，`import` 复制当前定义并接受 `targetId` 与 `name` 解决 id 或同名冲突，`publish` 在 `expectedVersion` 匹配时覆盖已存在的全局目标，内置资源只读。删除工程角色前先查看引用；`remove` 没有替换角色时拒绝被引用的删除，带替换角色时更新并保存每个受影响工作流的引用，不再写入固定版本。`ProjectInfo.missing` 每次读取都重新计算角色、模型、凭据、模块和模型工具能力等问题；保存工作流时依赖缺失允许作为草稿保存，运行前严格校验。

`POST /providers/:id/test` 接收 `modelId` 或候选 `model`。缺少凭据时不发送请求并返回 `requestSent:false`；有 fixture 客户端时优先检查凭据，凭据存在才使用 fixture 或真实客户端，请求只发送一条 `ping`，输出上限取 128 与模型 `maxOutput` 中的较小值。失败码分为 `AUTH_FAILED`、`MODEL_OR_ADDRESS_NOT_FOUND`、`ADDRESS_UNREACHABLE`、`CAPABILITY_MISMATCH` 与 `PROVIDER_ERROR`；响应、日志和错误详情不包含上游错误正文或凭据。

### Agent 定义与节点端口

`AgentDefinition` 可声明 `inputs`（外部输入）、`outputs`（命名输出）、`agentManage`（成员管理）和 `graphEdit`（子图编辑）。Agent 节点端口由当前角色定义推导：有自定义输入时不再提供默认 `task` 输入，否则使用 `{task: 'String'}`。有自定义输出时输出为 `text` 加各命名输出，否则保留 `{text, data}`。默认 `task` 和自定义必填输入在缺少值时由 `agentTask` 报 `MISSING_REQUIRED_INPUT`；多个输入以 `task` 为主任务，其余输入以 JSON 附在任务末尾。

Agent 通过结束工具 `finish_task({outputs})` 提交命名输出；`outputs` 的键必须已声明，未提交的必填输出由节点输出校验报 `MISSING_REQUIRED_OUTPUT`。

### 画布记忆池

`memory` 节点保存名称、可选用途以及条数和字符上限，默认 20 条和 5,000 个 Unicode 码点。运行按 Job、帧与节点定位池。新运行的池从空开始，同一运行的暂停、恢复与重试保留池。容量按脱敏后的正文计数，任一上限超出时从最早写入的条目开始逐条淘汰。超过字符上限的单条写入返回 `MEMORY_ENTRY_TOO_LARGE`，池内容保持原样。

Agent 按连线授权获得 `memory_read` 或 `memory_write`。当相应操作只有一个可选池时可省略 `pool`，多个池时必填。读取使用可选 `limit` 取最近条目，`skip` 跳过最新的若干条。结果按写入顺序返回。单条正文超出工具结果预算时，返回正文片段和 `nextOffset`，将返回条目的 `id` 与 `nextOffset` 分别作为 `entryId` 和 `offset` 继续读取。偏移按 Unicode 码点计算，条目被淘汰后续读返回 `MEMORY_ENTRY_NOT_FOUND`。显式指定未知或越权池返回 `FORBIDDEN`。工具写入回执在检查点中随池同步保存，条目被淘汰后，重放原调用仍返回原回执。角色工具配置、普通工具节点和模型发起的图编辑无法授予记忆权限。

旧版 `context` 节点在图校验中报告 `UNSUPPORTED_NODE_TYPE` 并提示重建。旧工程文件不被自动改写；无法安全读取时报告不支持并保留原件。

### 工程模块与工作流调用

工程模块资源 `ProjectModule` 由 `{name, description?, graph, layout?}` 组成；新模块必须包含一个入口和至少一个出口，公开端口由 `endpoints(graph)` 推导（入口输出为输入、出口输入为输出）。`Projects` 提供模块 CRUD，`Catalog.projectModules` 携带当前模块；`LibraryModule` 提供内部并发 `version`、`inputs/outputs` 与 `editable`（工程模块可编辑，内置特殊模块只读），不保存历史版本。`DELETE` 模块不会自动修改引用工作流。

`module` 节点优先解析工程模块（先于内置特殊模块）：`config` 为 `{name, projectModule?, constants?}`，节点按当前模块定义解析，不再保存或接受 `implementation` 版本；端点为模块图 endpoints，执行返回展开子帧并在子帧完成后自动发布结果（`Description.auto`），子流程等待/取消沿用引擎子帧机制。内置模块仍按原处理器和手动 child 管理。旧无 graph 模块可列出/编辑但不能作为节点调用；与内置同名且无有效图时回退内置。

`call` 节点 `config = {workflowId, constants?}`，目标解析自同工程 `projectWorkflows`，使用当前保存的内容；端口与执行同工程模块一样来自目标图 endpoints 并自动展开。`Service.start`（含 `startProject`）和带 `workflowId` 的严格 `validateProject` 在启动前调用 `checkWorkflowRecursion`，遍历根图、子图、call 目标与工程模块图，按 `(kind,id)` 判环并报 `WORKFLOW_RECURSION <名称 (id)> -> ...`；draft 保存和 draft 校验跳过递归检测。工作流调用的目标删除已连接的端口时由图校验报错。

### 成员管理、动态执行与图编辑

`agentManage` 与 `graphEdit` 是两项独立能力，运行时只在 Agent 正式运行于对应作用域时绑定工具。成员管理工具由 `@weave/tool-agent-manage` 的 `agentTeam` 提供：`list_agents`、`create_agent`、`assign_agent`、`collect_agent`、`stop_agent`、`remove_agent`；图编辑工具为 `read_graph` 与 `edit_graph`。管理状态保存在 `Job.teams`，随运行检查点持久化；作用域键为帧 ID（根帧或普通子帧）、`module:<节点槽 ID>`（模块编排）或 `<父作用域>#<成员 ID>`（成员的嵌套作用域）。成员 ID 是本次运行内全局递增的 `M<n>`，嵌套作用域的 owner 是成员实例。

帧策略 `FramePolicy` 可携带 `members`、`depth`、`templates` 与 `models`，由 `expand` 结果给出并在缺省时继承父帧。成员上限按作用域内非 `released` 成员计数；模板必须属于帧策略或模块 `participants` 白名单；成员模型默认只能是管理者当前模型，`models` 非空时改为该白名单；成员工具受当前工程 grants 约束，写入与 Shell 工具还必须也是管理者自身已具备的工具；临时角色固定为只读工具。模板带 `agentManage` 或 `graphEdit` 时要求嵌套深度至少 1，`graphEdit` 还要求管理者自身具备该能力；默认深度为 0。拒绝原因使用独立错误码：`MEMBER_LIMIT`、`TEMPLATE_FORBIDDEN`、`MODEL_FORBIDDEN`、`TOOL_FORBIDDEN`（`details.reason` 区分 `BEYOND_MANAGER` 与 `PROJECT_GRANT`）、`NESTED_MANAGE_DISABLED`、`CAPABILITY_ESCALATION`、`MEMBER_BUSY`、`RELEASED`、`NO_ASSIGNMENT`、`MEMBER_FORBIDDEN`（`details.reason` 为 `SELF` 或 `CROSS_SCOPE`）与 `MEMBER_NOT_FOUND`。

`assign_agent` 返回 `childInvocation` 等待，同一响应内并行的分派由 `Runtime.agent` 循环并发执行成员调用，按 assignment 结算并把正文与命名输出回填给管理者；成员等待用户回答时等待 ID 沿节点 `waits` 向上传递。暂停恢复沿用成员实例、调用与等待位置，已完成 assignment 不重复调用模型。`stop_agent` 与 `remove_agent` 先标记忙碌 assignment 为 `stopped`、中止成员运行并取消其 invocation，使其挂起的交互失效并唤醒等待该成员的管理者节点；移除再按成员实例创建时的作用域释放实例。成员与 assignment 历史保留在 `Job.teams`。`Runtime.team(scope)`、`Runtime.teams()` 与 `Runtime.validateGraph(graph)` 供业务模块读取成员视图和校验交付图。

图引擎提供 `editGraph(run, frameId, operations, info)`：一次提交 `addNodes`、`updateNodes`、`removeNodes`、`addEdges`、`removeEdges`，只允许修改未执行节点与指向未执行节点的边；操作应用到候选图后执行整图 run 校验，失败时原图与槽位不变，成功后替换帧图、为新增节点建立槽位并记录 `GraphEditRecord` 到 `frame.edits`。`PublicFrame.edits` 与交付暴露变更；端点节点、`module`/`call`/`subgraph` 节点的增改以及超出编辑者自身能力的写入、Shell、管理授权由运行时能力检查拒绝（`ENDPOINT_NODE_FORBIDDEN`、`NODE_EDIT_FORBIDDEN`、`CAPABILITY_ESCALATION`）。`Service.saveRunModule(projectId, runId, {name, description?, nodeInvocationId?})` 只接受尚未结束的本机运行：读取传入节点槽的子帧当前图（省略时根图），经工程模块创建校验后新增模块资源，不修改原工作流或模板；终态运行与工程镜像返回 `RUN_TERMINAL`，历史只读入口不提供该操作。

`agent-execution` 模块（见 [Workflow Modules](../workflow-modules/docs/agent-execution.md)）在编排阶段以 `module:<槽 ID>` 作用域运行编排 Agent，通过 `deliver_task_document` 与 `deliver_execution_plan` 收集任务文档、总结与可执行子图；模块生成 `ExecutionPreview` 并以 `execution_preview` 交互请求确认，随后以帧策略展开子图，完成后交付总结、文档、最终图、出口输出、成员视图、全部作用域与 `edits`。预览交互与结果字段见[接口参考](../../docs/backend/api.md#12-工程资源库与连接测试)。

### 运行快照、归档与只读历史

每次启动都按当前定义创建全新运行，旧运行不改写，也不提供局部重跑、单节点试跑或失败重开入口。工程运行快照路由返回 `{...snapshot, live}`；`GET /projects/:id/runs/:runId/trace` 返回 `{entries, more, next}` 并支持 `after/limit/node/invocation/evidence`，单页最多 500 条，可继续翻页。本机数据库中的在途运行沿用 `/runs/:id/events` 事件流并只允许终止；已进入终态的本地记录与仅存在于 `.weave/runs` 的工程镜像均为只读历史，`actions` 不再提供控制、删除、保存模块或资源写入。终态归档先写入公开快照与冻结轨迹/用量/能力摘要，确认可读后释放私有实例上下文、完整技能副本与恢复材料；镜像写入失败保留归档所需材料并在恢复或后续核对时重试。`Snapshot.archive` 报告 `done` 或 `pending`/错误，规则见[运行生命周期与快照](../../docs/backend/runs.md)。

交付/仓库接口会按已知工程工作区的外部清单定位历史运行文件，读取受审文件、差异、下载与预览（应用仍遵守当前工作区与 Git 状态检查）。运行期间的交互、审批与检查器行为见[画布与运行控制](../../docs/guides/canvas.md)、[侧卡与 Agent 运行过程](../../docs/guides/inspector.md)与[提问、待处理与交付](../../docs/guides/interactions.md)。

## 运行与恢复

`library.publish` 以版本 0 新建资源，服务生成 ID；对已有身份发布时校验内部版本并替换当前正文。`await service.start({workflowId, workspaceId, inputs})` 在当前工程与工作流上启动全新运行，绑定本次可访问的目录、图、角色、工具和模型定义，先提交再调度；传入 `version` 返回 `INVALID_VERSION`。`startProject` 在同一工作流已有活动根运行时返回该运行；多个工作流可并行，默认最多 4 个活跃运行、每根 8 个计算节点、全局 4 个模型请求。`idle()` 等待当前可执行工作收尾，等待用户的实例仍保留。

`control` 提供取消与内部暂停/继续命令；工作台不暴露手动暂停或继续按钮。必需能力失效时运行进入系统暂停并写入原因，条件恢复后由服务重新核验并自动唤醒原根运行，终止请求优先于迟到的恢复通知；规则见[运行生命周期与快照](../../docs/backend/runs.md#23-谁负责恢复)。`answer` 使用交互自身修订号，草稿只保存，正式回答登记继续资格。运行快照和事件在同一事务提交，调度以数据库为准。启动检查未终结运行、已保存回答和原调用，校验工作区、模型及检查点格式。写入意图先于文件操作落盘。只有意图时通过实际内容摘要核对，未知状态保留资源占用。

执行环境由 [@weave/runtime](../runtime/README.md) 的 `Runtime` 提供，绑定当前工作目录和实例，处理工具权限、模型请求并发、用户交互与退出通知；Core 通过构造参数注入工作区、供应商与凭据查询、通知函数、并发限制、文件锁与停止信号。宿主可通过 `extensions.modules` 注册业务处理器，`records` 增加端口记录校验器。`options.client` 可注入离线模型。移除扩展后自定义图仍可运行。Core 根入口继续转发 `types` 函数与 `Extensions` 类型。

## 本机 API

本机 REST 前缀 `/api/v1`、会话 Cookie、CSRF、来源限制、请求体上限、路由顺序、错误状态映射与 SSE 传输由 [@weave/http](../http/README.md#本机-api) 提供。Core 侧提供对应能力：`toolCatalog` 与 `nodeCatalog` 返回工具和节点目录，`resourceCollections`、`resourceRows` 与 `resourceItem` 读取当前资源，`runSummaries`、`artifacts` 与 `specifications` 提供查询，`legacyCommand` 处理旧版命令的回执、事务与 owner 绑定，`describeError` 输出脱敏后的错误分类、状态与当前版本。

`Service.terminals` 是由 [@weave/terminal](../terminal/README.md) 提供的工程终端管理器，按服务进程保存在内存中，不读写数据库、运行快照、轨迹、日志或审批；HTTP 层把已鉴权会话标识作为所有者传入。`closeProject(projectId, leaseId?)` 在释放编辑引用的同时结束所属终端并返回清理结果；`moveProject(projectId, target, expectedVersion)` 在迁移目录前结束终端，清理未完成时取消迁移并报告残留。`workspaceChanges(projectId)` 只读返回工程目录内的 Git 文件清单，包含 Git 报告的工程元数据，范围裁剪、重命名两端、重复路径合并与特殊路径解析见[工程终端与 Git 变更](../../docs/guides/workspace.md)与[接入说明](../../docs/development/integration.md#4-git-文件清单)。

事件源由 `Service.events` 持有：`publish` 广播持久事件与瞬时通知，`listen` 登记监听并返回取消订阅函数，`highWater` 与 `page` 提供高水位和分页读取，`close` 在关服时通知所有连接。取消订阅可重复调用。监听器同步抛错时，事件源移除该订阅并通知其关闭。发送或关闭失败时记录 `event.listener_failed`，其他订阅、镜像写入和运行调度继续执行。HTTP 连接、补读循环、队列与编码在 [@weave/http](../http/README.md#事件补读与背压) 实现。

## 内置目录

`templates` 指向[模板目录](../../templates/)，服务首次载入时按文件名登记角色和按子目录名登记工作流。内置记录只读，可另存为自定义资源。安装不会覆盖工程里已有的同名当前资源。模块按调用提供额外工具，普通 Agent 无权选择其他角色的协作工具。

## 规格和交付

`POST /specs/import` 接收 `workspaceId`、`title`、`markdown` 和非空字符串数组 `criteria`，返回固定的 `{id,version}`。`GET /specs?workspaceId=…` 列出已发布设计，`GET /specs/:id?workspaceId=…&version=…` 返回指定快照。运行入口的规格端口接收版本引用，服务从已绑定的工作区读取正文。

`GET /artifacts` 与运行快照展示独立的导出结果。`POST /artifacts/:id/retry` 接收 `expectedVersion` 和 `action`，支持 `retry`、`copy`、`keep` 和仅限冲突状态的 `overwrite`。重试无需模型请求。导出操作的响应只表示受理，可再次获取状态。

## 受审交付

受审仓库核验、受审文件读取与规格文档导出由 [@weave/delivery](../delivery/README.md) 提供，Core 注入数据库、当前工作区查询与受审结果读取，并在检查点事务内传入文档登记所需的值。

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

[仓库路由](../http/src/repository-http.ts)对文件、差异和下载直接返回提交中的内容。交付文件不会经过诊断日志脱敏，分享前需自行核对内容。验证用例见[执行和交付](../../tests/integration/execution.test.ts)。

## 启动资格与公开快照

`await service.startProject(...)` 和 `await service.start(...)` 共用[启动检查](../../docs/backend/runs.md#2-启动与执行)。命令回执和已有活动运行优先，失败释放新取得的租约。

`Snapshot.specifications` 来自已完成出口的规格类型端口。`delivery` 还要求结果与执行模块的正式输出一致。`discussion` 只包含公开发言、裁决与审查结果。`GET /runs/:id/trace` 可同时用 `node` 筛选节点调用和 `invocation` 筛选单次角色调用。模型私有续传块从公开结果移除，持久记录和实时预览分别提供。

## 命令边界

| 操作 | 可以改变的状态 | 不能触发的动作 |
| --- | --- | --- |
| 业务问答 | 草稿或正式回答，正式提交后登记恢复资格 | 用草稿推进工作流 |
| [Shell 审批](../tool-shell/README.md) | 当前命令的决定，可选本运行后续命令的授权 | 代答其他已排队命令、越过工作区禁止策略 |
| [模型中断](../agent-node/README.md#模型中断) | 从完整步骤重发，可调整本次调用的输出预留 | 执行半截工具参数、重放已完成工具 |
| 系统暂停与自动恢复 | 能力/凭据等条件恢复后由服务复核并唤醒原运行 | 人工手动暂停、继续或跳过阻塞原因 |
| 终态历史 | 只读快照、轨迹与交付摘要 | 运行控制、回答、保存模块、重跑或资源写入 |
| 计划修订 | 派生新草稿，再按版本确认 | 修改正式版本或批准 Shell |
| 未知效果 | 活跃调用通过待办核对，终态与历史子图只补证据 | 自动重跑原命令 |
| 导出冲突 | 对应导出记录可保留、另存或按版本确认覆盖 | 重跑 Agent、用过期版本覆盖标准路径 |
| [仓库准备与交付](../../docs/backend/api.md#10-仓库和受审文件) | 经确认初始化、首次提交或快进到受审提交 | 自动暂存用户文件、改写分叉历史或推送 |

节点等待子调用时只需显示进度。可执行命令以当前快照和交互修订号为准。资源删除、权限变化或计划被替换后，读取已有回执不会重新执行操作。

## 命令失败

回答、草稿、核对和控制命令在事务内登记内存回滚动作。回执写入失败时，恢复原运行版本、待办和节点状态，保留独立分支正在使用的对象。事件源测试见[事件用例](tests/events.test.ts)，补读与慢连接见 [HTTP 事件测试](../http/tests/events.test.ts)。

## 角色与授权

角色解析使用当前目录中的工程角色或全局/内置角色，节点不再固定或补入历史版本，已删除角色不能用于新运行。默认模块启用 `strictForms`，表单的 `resource: 'agent-templates'` 字段按目录验证。静态验证不占用模型请求，也不要求会话密钥。配置供应商和模型使用公开字段清单，凭据通过专用接口提供。排队模型请求在真正派发时读取当前凭据，原运行绑定的地址或协议变化会中止调用。

## 正常关闭和意外中断

`close()` 停止派发，通知模型请求中断，清理所有活动和待答实例的 Shell，并结束本进程持有的终端会话。中断回复通过原调用转成交互，重新请求需用户选择。进程退出凭证和工具结果分开登记，恢复可按同一 `process_id` 和已确认的退出记录结算。后台仅有启动成功记录且没有可靠退出凭证时，恢复报告 `BACKGROUND_EXIT_UNKNOWN` 并保留未决操作。服务不按旧 PID 接管或重跑进程。参见[关服测试](../../tests/integration/shutdown.test.ts)。

调度写入失败后，服务阻止该内存实例继续保存并关闭其进程。重启先按工程取得恢复引用，再恢复未决文件路径的锁、导出和调度；未取得工程引用的工程保留检查点进入待处理列表。日志中的 `scheduler.error` 指示需要检查存储与最后一次有效快照。

### 退出摘要、写入冻结与通知意图

`quitSummary()` 汇总全部非终态根运行，包括因工程被占用或路径失效而尚未载入内存的运行：`activeRuns` 是运行总数，`pausedRuns`、`pendingApprovals`、`pendingInteractions` 与 `backgroundProcesses` 是其中可重叠的子集，不能相加当作运行数；`projects` 列出涉及的工程，`runs` 按运行给出状态与三项计数，`revision` 在提交、删除和恢复后递增。待审批包含 `shell_approval` 与 `approval` 交互；后台进程是尚未确认退出的后台 Shell 操作。读取快照失败时方法抛出错误，由调用方转成“未知”，不能当作零任务。

`freezeExternalWrites(frozen = true)` 与 `externalWritesAccepted()` 只控制新的外部写请求是否被接受，不停止运行、不阻止已开始的检查点、镜像、工具进程或数据库写入；HTTP 层据此返回 `HOST_STOPPING`。恢复写请求由 `freezeExternalWrites(false)` 完成，最终关闭仍由 `close()` 负责。

`subscribeNotices(listener)` 在业务状态提交后产生通知意图，返回取消订阅函数。意图只在当前进程内产生且不持久化：新审批进入待处理时给出 `approval-pending` 与 `interactionId`；根运行进入 `completed` 时给出 `run-completed`，进入 `failed` 或 `blocked` 时给出 `run-failed`，两者携带终态事件序号 `terminalSeq`。同一审批只通知一次，后续与它无关的检查点不重复；恢复、回放与重连不补发历史审批或已完成/失败事件。父子图只按根运行终态通知；意图携带工程 ID/名称、运行 ID、事件键、经脱敏过滤并截断的摘要与可选原因码，不含命令正文、路径、密钥或模型输出。订阅者抛错只记录 `notice.listener_failed`，不影响已提交状态、镜像和其他订阅者。

通知的系统展示、去重与点击路由由桌面主进程负责；本包的契约见[后台任务与异常恢复决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-background-lifecycle.md)。验证见[退出摘要集成](../../tests/integration/quit-summary.test.ts)、[通知意图集成](../../tests/integration/notifications.test.ts)与[写入冻结集成](../../tests/integration/freeze.test.ts)。

## 终态和历史子图补证

操作的 `canReconcile` 为真时可提交 `{expectedVersion, remark?}`，版本取自操作，说明最多 4096 个字符。Git 核验在事务外只读执行，工作树内的文件须先验证创建登记与当前树身份。命令提交时再比较工作区和操作版本。无法核实时，有说明就追加到 `remarks` 并保留未知状态，空说明返回 `INSUFFICIENT_EVIDENCE`。补证不会唤醒运行，只有核实的文件结果才会在事务成功后释放路径锁。

轨迹可通过 `evidence` 精确筛选包含指定证据引用的请求。每个模型请求记录实例、模型和调用标识。工具条目同时保留 `result` 与实际回填的 `modelContent`。独立工具节点的报告也覆盖反馈历史和已替换的子图。

## 能力库装配

Core 通过 `Capabilities` 适配器装配 [@weave/skill](../skill/README.md)、[@weave/skill-filesystem](../skill-filesystem/README.md)、[@weave/tool-skill](../tool-skill/README.md)、[@weave/mcp-client](../mcp-client/README.md) 与 [@weave/mcp-manager](../mcp-manager/README.md)，并把窄接口作为 `Config.capabilities` 交给 Runtime。适配器按工程解析技能来源（工程受管、工程 `.agents`、自定义根、本机、用户和随包目录），在运行开始时固定所需技能正文、资源清单、MCP 工具描述与授权上限，并为角色实例从快照准备；本机服务配置、凭据、自定义根和授权版本保存在工作区或本机状态。服务启动只加载配置索引，显式测试或启用才建立 MCP 连接；运行按实例获取业务连接引用，成员释放或运行结束释放连接。

技能管理、MCP 配置与凭据的接口和校验见[能力库 API](../../docs/backend/api.md#13-能力库技能与-mcp)，工作台交互见[能力库](../../docs/guides/workbench.md#53-能力库)。错误以 `SKILL_*`、`MCP_*`、`TARGET_CHANGED`、`TOOL_REVOKED` 等代码报告；凭据只写不回读，响应经统一脱敏过滤。
