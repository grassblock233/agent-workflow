# 后端设计

本文是后端文档的主入口，面向后端维护者说明本地服务的模块职责、业务运行、持久化与权限边界，并作为 HTTP API 和 TypeScript 工作流宿主的参考。不涉及前端页面布局、历史演变或运维教程。模型接入细节见[DeepSeek API 接入参考](deepseek-api.md)，文档总览见[设计文档总览](../README.md)。

## 1. 架构总览

```mermaid
flowchart TD
    UI[Workbench] --> API[Express HTTP API]
    API --> S[应用层 Service / Context]
    S --> C[WorkspaceCatalog]
    S --> T[工具请求与审批]
    S --> A[需求分析 analysis]
    S --> E[任务执行 execution]
    A -->|经 Context 调用 Agent| H[WorkflowHost]
    E -->|经 Context 调用 Agent| H
    S -->|注入模型接口| H
    M[DeepSeek 适配器] -. 实现模型接口 .-> H
    H -->|快照与待处理工具请求| S
    S --> DB[SQLite]
    C --> DB
    C --> F[工作区 .weave]
    T --> Fsys[文件、Shell 与依赖下载适配器]
    E --> G[Git worktree]
```

[服务入口](../../src/server/index.ts)在一个 Node.js / TypeScript 进程内装配 HTTP 路由、应用服务、目录浏览、模型客户端与 SQLite 存储。HTTP 层只负责请求和响应以及错误映射；运行与图的公开字段由应用服务投影，路由不读取 SQLite 记录或宿主快照。前端通过 HTTP 轮询已提交的业务状态，而不是订阅模型 token 流。

应用层的 [Service / Context](../../src/server/application/run-service.ts) 管理运行调度、问答、恢复与状态投影；[WorkspaceCatalog](../../src/server/application/workspace-catalog.ts) 管理工作区绑定、规格及图版本；[工具请求处理器](../../src/server/application/tool-requests.ts) 负责权限判断与审批，再交由基础设施执行。业务编排通过 [WorkflowContext](../../src/server/runs/context.ts) 推进阶段、保存检查点和读取运行输入，不直接访问应用服务的 SQLite 记录。`infrastructure/` 提供 SQLite、文件、Git worktree、Shell、下载和 DeepSeek 适配器；宿主只依赖 `workflow/model.ts` 的模型调用契约，不直接依赖 DeepSeek 实现。

模型客户端直接请求 `DEEPSEEK_BASE_URL` 指定的完整地址，不追加路径；`DEEPSEEK_MODEL` 设置请求中的模型 ID，留空时使用 `deepseek-flash`。接入细节见[DeepSeek API 接入参考](deepseek-api.md)和[环境变量示例](../../.env.example)。

业务 `Diagram` 描述画布节点、连线、角色、提示词和任务配置。业务层读取其配置，例如执行任务的依赖；发布、独立审查和交付等强制关口仍由[业务编排](../../src/server/runs/workflows.ts)控制。编辑画布不会把这些关口改成可自由跳过的路由。

内置 Agent 提示词集中维护；角色预设、图版本覆盖、动态角色和调用时的消息组装见[Agent 提示词来源](agent-prompt-sources.md)。

宿主 `Graph` 是由 TypeScript 定义的可执行契约，包含节点输入校验、结果解析和按 `outcome` 选择的路由。业务主链路由 `analysis` 或 `execution` 推进；每次需要 Agent 时，业务服务为该次调用构造单节点宿主图。因此一个业务 `runId` 对应多次宿主调用，不能用宿主运行结束来判断规格发布或代码交付。宿主自身支持的完整组图能力见 §5。

## 2. 业务运行

### 2.1 需求分析

`analysis` 接收需求文本，普通可写目录即可启动。默认图 `analysis-default-2` 依次进行澄清、设计群聊、草稿、独立审查群聊和最终裁决。简单需求每场讨论一个议题，两位顾问依次发言一轮；复杂需求每场最多四个议题，每个议题最多三轮，每轮至少两位顾问发言。一次点名计一轮，末轮仍有需用户决定的分歧时进入问答。模型读取当前轮发言和已定事项，完整发言保存在会话中。新建运行可使用保存的自定义图；此前图版本创建的未完成旧分析运行不会恢复或续跑。

默认图首次审查退回时自动定向修订一次。从第二轮起，每次退回都由用户选择追加一轮或结束分析；退回稿可通过 `conversation.draft` 查看，剩余阻塞项见公开审查裁决。选择结束时，运行以 `status: completed`、`phase: reviewing` 结束，不发布规格。

阶段为 `clarifying`、`discussing`、`reviewing`、`published`。审查通过才发布正式规格并返回 `specRef`。未选择 `autoExecute` 的运行止于规格发布；选择联动时，启动分析只确认工作区为已初始化的 Git 工作树根目录，不准备基线或写入 Git。发布后由下游执行运行按 §2.2 准备基线。交接失败不影响已发布规格；重试交接不会重新发布，同一运行成功交接始终指向同一个下游运行。交接 `started` 表示下游运行已创建，不表示其准备已通过。

### 2.2 任务执行

`execution` 从 `specRef` 开始，规格可由分析发布或直接导入。启动时核对规格摘要、固定正文，并确认工作区为已初始化的 Git 工作树根目录。直接执行与自动交接都在 `planning` 阶段准备并固定 Git 分支及基线提交；基线确认前不调用编排器或任务 Agent，不创建任务 worktree。

准备阶段核验本地 Git 配置及工作区状态。干净且有提交的本地分支直接用作基线；干净的 detached HEAD 从当前提交创建并切换到运行专用分支，不覆盖同名分支。无提交、无项目文件且无暂存内容时，通过现有业务问答接受文本 `同意` 或 `拒绝`；只有同意且重新检查仍满足条件，后端才创建首次空提交。拒绝、仓库有未提交的项目变更、首次提交前已有文件或暂存内容，均结束本次准备并返回失败原因，不自动暂存、提交用户内容、重置或清理。`.weave/` 是服务元数据，不计入项目文件。

业务层将规格编排为无环任务依赖，按批并行执行前置结果已齐备的任务。各 Agent 在专属 worktree 中工作，后继任务可使用前置任务的提交。汇总者先在工作树处理能解决的冲突；需要人工决策时，问题会给出对应工作树位置。

阶段为 `planning`、`executing`、`merging`、`merged_pending_review`、`repairing`、`delivered`。`merged_pending_review` 表示代码已合入用户工作区，尚未验收。审查者在受审提交的独立工作树核对验收项；仓库根目录声明的适用 Node、Cargo 或 Go 测试须有对应命令的实际成功记录。必要检查未通过、缺少证据或工作区与受审提交不一致，都不能宣告交付。审查未通过可进入修复轮；只有 `status: completed` 且 `phase: delivered` 表示交付，`review.reviewedCommit` 标识受审提交。

审查结果的 `issues` 是触发返工的阻塞项，`suggestions` 是不阻止交付的建议。

### 2.3 状态、轮次和图版本

`status` 表示运行能否继续推进：`running`、`waiting`、`completed`、`cancelled`、`interrupted`、`failed`。`phase` 表示业务位置；`round` 是规格返工或代码修复的轮次，不是单个议题的发言轮数。即使状态仍为 `running`，也可能已有可答问题。

图的固定节点和具名边表示强制关口与流转原因，任务边表示前置结果依赖，讨论的往返边可用于点名。保存图产生新版本，不修改源运行。运行可显式选择同工作区、同工作流类型的版本；绑定了规格摘要的生成图必须与启动规格匹配。物化图的角色和任务文本从工作区节点文件读取。`graphRevision` 是启动时可选的文件修订校验，与业务运行的数字 `revision` 不同。

## 3. 存储、恢复与权限边界

### 3.1 存储与恢复

[存储适配器](../../src/server/infrastructure/storage.ts)用 SQLite 保存运行元数据、输入快照、问答、宿主快照、工具结果和操作意图。运行事件保存在独立日志表，提交成功后输出到服务终端，也可通过 HTTP 日志游标查询。重启需使用同一 `DATA_PATH`；同一数据库只由一个后端进程推进。工作区 `.weave/specs/<specId>/<version>.md` 保存规格正文，`.weave/graphs/` 保存物化图和节点文件，`.weave/runs/` 保存部分运行节点文件；Git 记录任务提交和受审提交。外部修改已登记的规格会使读取或执行启动返回 `409`；使用修改稿时，重新导入正文取得新的 `specRef`。

恢复复用已提交的结果，包括执行运行保存的基线和已核对的基线准备结果。若有外部操作意图或模型请求启动记录，却无法确认结果，运行进入 `interrupted`，不自动重放；重新发起模型请求可能重复计费。工作树分支、提交或用户文件与预期不符时不强制覆盖。取消停止后续推进，不回滚已确认的基线 Git 写入或已合入文件，也不等于清理 worktree。临时工作树可能保留冲突或验收证据，清理前可用 `git worktree list` 核对。

顾问发言（含解释和依据）、用户裁决后的讨论小结与执行集成说明使用非空文本回复，不启用 JSON Object 模式，也不进行 JSON 语法重试或字段修复。宿主将文本包装为原有 `text` 或 `summary` 对象后保存，公开讨论与回复检查点的结构不变。主持人的收敛判定仍返回包含 `converged`、`summary`、`options` 的结构化对象，任务规划、工具参数和验收结果也保留结构化契约。

两条主流程中，模型产生合法 JSON 对象不等于业务步骤完成。步骤契约解析并校验字段，业务直接使用解析结果；回复检查点、节点完成状态和完成事件在同一事务提交。旧回复也须通过对应契约才能复用。合法 JSON 的字段错误最多触发一次无工具最终回复修复，修复只依据已有输入和证据；截断、取消、传输失败和运行时门禁不触发此修复。修复请求在发出前占用独立持久化步骤，结果未知时不重发。若旧版超限议程已经产生讨论记录，不把替代议程覆盖到既有讨论上。

模型诊断区分 JSON 格式、字段契约、截断、输入额度和运行时错误。诊断保留阶段、步骤、字段路径和额度等元数据，不复制模型原文或密钥。

执行 Agent 的任务提交首次成功保存后，「完成工作区操作」的诊断详情包含该任务的 `commit`、`summary` 和 `checks`；无变更任务仍须满足证据与说明要求。详情仅输出到服务端终端和本地诊断日志文件，沿用现有脱敏与长度限制，不写入 SQLite 运行日志，也不随 HTTP 日志接口返回。恢复复用提交时不会再次输出，历史日志不补写。

执行运行因模型网关 HTTP 400 或 524 失败，且有可重试的模型检查点时，可以由用户显式续跑。若服务关闭后只留下当前轮已发出请求、未保存模型结果的宿主检查点，运行进入 `interrupted`，查询同时返回 `canResume: true` 和 `resumeRequiresConfirmation: true`；用户确认可能重复计费后才重发未确认的模型请求。续跑沿用原运行、轮次和工作树，复用已保存的提交、回复、工具结果和审批。未知结果的 Git 或 Shell 操作、独立回复修复请求不适用此续跑规则。

返工编排因缺少 `task` 文本失败，但已保存的编排结果含可用的 `prompt` 职责时，也可从该结果续跑。网关失败和可恢复的返工编排只返回 `canResume: true`。

### 3.2 工作区与工具权限

浏览和绑定以服务账号主目录（`os.homedir()`）为边界。客户端使用浏览返回的相对路径，空字符串代表主目录。绝对路径、盘符、UNC 路径、父级穿越、符号链接和 Windows 目录联接均不允许。绑定记录规范路径及目录身份，身份变化须重新绑定；既有绑定按原记录校验，不受浏览入口的相对路径要求影响。

宿主记录的业务问题与外部工具请求分开。业务问题由用户答复；外部工具由服务端适配器按节点的授权范围校验、执行并回填结果，浏览器不能直接提交工具执行结果。受控文件工具拒绝越界路径、链接、特殊文件、`.git` 和 `.weave`；内部 Git 操作使用固定参数并禁用钩子。

原生 Shell **没有沙箱**。执行、测试以及重试命令都须单次批准；拒绝只返回工具错误，不执行命令。批准后以服务进程用户身份运行，可以访问工作区外文件和网络。精简环境变量、限制输出和超时不构成隔离。内建 `fetch_dependency` 同样须单次批准，只接受 `WEAVE_DEPENDENCY_ORIGINS` 中显式列出的 HTTPS 源，不跟随重定向；名单不限制原生 Shell。

## 4. HTTP API 参考

服务监听 `127.0.0.1`，[路由](../../src/server/app.ts)拒绝非本机 Host 或跨源浏览器请求（`403`）。以下路径均相对于 `/api`；路径段中的 ID 用 `encodeURIComponent` 编码。写请求使用 `Content-Type: application/json`，否则返回 `415`。错误响应为 `{error}`。

### 4.1 工作区与规格

| 请求 | 成功响应与约束 |
| --- | --- |
| `GET /workspaces/directories?path=…` | `200 {path,parentPath,directories}`；省略 `path` 时列出主目录，其 `parentPath` 为 `null`。`directories` 是按名称排序的 `{name,path}` 数组，不包含文件、链接或文件内容。路径规则见 §3.2；无效路径返回 `400`，目录不存在返回 `404`。 |
| `POST /workspaces` | 请求 `{path}`；返回 `201 {workspaceId,path,gitReady}`，响应 `path` 是规范绝对路径。空目录也可绑定；`gitReady` 由只读探测得出，仅表示路径是可发起执行准备的 Git 工作树根目录，不保证已有基线或可通过 §2.2 的配置与状态检查。 |
| `GET /workspaces/:id` | `200 {workspaceId,path,gitReady}`；只读探测语义同绑定。绑定不可用或目录身份变化时返回 `409`。目录不可用时，仍可读取已保存的运行记录。 |
| `POST /workspaces/:ws/specs` | 请求 `{markdown}`，返回 `201 {specRef:{specId,version}}`；不要求先运行需求分析。空正文或包含 NUL 的正文返回 `422`。 |

### 4.2 图版本

| 请求 | 成功响应与约束 |
| --- | --- |
| `POST /workspaces/:ws/workflows` | 请求 `{specRef}`，从已登记的规格生成执行图，不启动业务运行。返回 `201 {graphVersion,diagram,positions,paths,revision,checks}`；规格不存在返回 `404`，正文与登记摘要不符返回 `409`，模型结果不满足编排契约时返回 `422`。 |
| `GET /workspaces/:ws/graph-versions/:id` | `200 {diagram,positions,paths,revision,checks?}`。`paths` 将节点 ID 映射到工作区相对文件路径，`revision` 是物化布局与节点文件的内容摘要。可同时传入查询参数 `specId` 和 `specVersion` 检查恢复的执行图与规格是否匹配。该工作区下未登记的版本返回 `404`，规格摘要不匹配返回 `409`。 |
| `POST /graph-versions` | 提交 `nodes,edges,agents,maxRoundsPerTopic` 和可选 `positions`，另选一种基线：`{sourceRunId,sourceRevision}`（数字运行修订），或 `{workspaceId,sourceVersion,sourceRevision}`（文件摘要）。返回 `201`，形状同生成图响应，但 `checks` 仅在有记录时返回。基线过期返回 `409`；未知角色、失效引用、任务成环或缺少强制关口返回 `422`。 |

### 4.3 运行与查询

| 请求 | 成功响应与约束 |
| --- | --- |
| `POST /runs` | 请求顶层含 `workspaceId,kind,input`，可选 `graphVersion,graphRevision`。分析的 `input` 为 `{text,autoExecute?}`（省略时不联动）；执行的 `input` 为 `{specRef}`。返回 `202 {runId,status,graphVersion}`，表示已接受调度，不代表基线准备已通过或已经交付。图版本不存在或不属于该工作区和类型时返回 `404`；需要 Git 但未识别为工作树根目录、图文件修订或规格摘要不匹配时返回 `409`。启动及运行内准备条件见 §2。 |
| `GET /analysis-sessions` | `200 [{workspaceId,path,runs:[{id,text}]}]`；只列需求分析会话，新的会话在前。 |
| `GET /tasks` | `200 [{runId,kind,workspaceId,workspacePath,title,phase,status,done}]`。按任务起始运行倒序排列，分析任务用交接运行的阶段和状态展示进度，独立执行单列。只有进入 `delivered` 且状态为 `completed` 的执行将 `done` 标记为 `true`。 |
| `GET /runs/:id` | `200`，返回 `runId,workspaceId,kind,status,phase,round,revision,graphVersion`，以及已有的 `specRef,handoff,mergedCommit,review,error`。可续跑的执行另有 `canResume: true`；需要确认模型重发时另有 `resumeRequiresConfirmation: true`，见 §3.1。需求分析另有 `conversation`，其中 `discussion[].order`、`questions[].order` 与 `answerOrder` 使用同一 SQLite 插入顺序，不是时间戳。 |
| `GET /runs/:id/graph` | `200`，返回 `graphVersion,revision,maxRoundsPerTopic,nodes,edges,agents,instances`，有记录时附 `positions` 与按轮次划分的任务 `rounds`。节点含 `id,kind,agentId?,state`，边含 `from,to,outcome?`，角色含 `id,role,prompt,task`。`instances` 区分同一模板在不同轮次的调用，不返回私有消息。 |
| `GET /runs/:id/logs?after=…` | 按递增日志 ID 返回 `{entries,more,status}`。省略 `after` 从头读取；游标须为非负安全整数的十进制字符串，否则返回 `400`。每页最多 100 条，使用最后一条 `id` 作为下一次 `after`；无新记录时 `entries` 为空、`more:false`。 |

执行运行的图响应另外包含 `taskResults[轮次][任务 ID]`，每项只含 `commit`（完整 Git 哈希）、`summary`（执行摘要）和 `checks`（按回复顺序的任务验收条件）。服务端从同次任务调用的已校验回复和已保存的任务提交组装结果，不返回该回复的原文、提示词或工具记录。历史轮也使用这些检查点；缺少任一有效记录时省略该任务，不用整轮合入提交补齐。没有可用结果时返回空对象。`checks` 不表示独立审查已通过，结果更新也不要求运行 `revision` 变化。

执行图还返回按轮次索引的 `mergeResults` 和 `reviewResults`。汇总项只含 `commit` 和 `summary`，同轮已校验的摘要与确认合入的提交缺一不可。审查项含 `reviewedCommit`、`verdict`、按原顺序的 `items`、`issues`、`suggestions` 和可选 `noTestsReason`；`items` 含 `check`、`passed` 和证据说明 `evidence`，不含工具记录。服务端完成验收和测试判定后才按轮保存正式审查结果；换轮不覆盖旧轮，不从旧模型回复推断缺失结论。两个映射缺少该轮结果时省略该轮，均无结果时各返回空对象。

### 4.4 问答、审批与运行控制

| 请求 | 成功响应与约束 |
| --- | --- |
| `GET /runs/:id/questions` | `200`，返回未答问题数组。条目以 `id,runId,kind,question` 标识，选择题可含 `items,draft`；审批为 `tool_approval`，含相应的 Agent、调用、命令与目录或 URL 与目标路径等上下文。 |
| `POST /runs/:id/questions/:qid/draft` | 请求 `{index,answers}`，返回 `204`。仅适用未关闭的多项业务问题；`index` 从零起算且须在题目范围内，`answers` 与问题数等长，当前位置之前必须已有有效答案，未答项为 `null`。无效草稿返回 `422`，问题不可编辑返回 `409`。 |
| `POST /runs/:id/questions/:qid/answer` | 请求 `{answer}`，返回 `204`。普通业务问题用文本，多项问题用完整答案数组，审批用 `{allow:true}` 或 `{allow:false}`。重复答复或问题已关闭返回 `409`；无效答案返回 `422`。 |
| `POST /runs/:id/resume` | 请求 `{}`，返回 `204`。可续跑已取消的需求分析会话，或带 `canResume: true` 的执行运行；有 `resumeRequiresConfirmation: true` 时，调用者须先向用户告知重复计费风险并取得确认。请求本身即为续跑指令，不符合续跑条件或运行修订已改变时返回 `409`。恢复规则见 §3.1。 |
| `POST /runs/:id/handoff` | 对已发布规格发起手动交接或重试，传 `{}` 使用默认工作流，传 `{graphVersion,graphRevision}` 使用选定版本。返回 `200 {status:"started",runId}` 或 `200 {status:"failed",error}`，没有可交接规格返回 `409`。重复交接返回同一个执行运行。 |
| `POST /runs/:id/cancel` | 请求 `{}`，返回 `204`；取消语义见 §3.1。 |

需求澄清的 `ask_user` 参数为 `{question,items:[{question,options:["选项 A","选项 B"]}]}`。外层 `question` 是批次标题，`items` 按显示顺序提供 1–24 道题，每题有 2–12 个不同的非空选项。工具等待整批答案后继续；不要求选项的调用仍兼容只传 `question` 的自由文本问题。

每项答案为 `{option:0}`（从零起算）或 `{custom:"其他方案"}`，但 `purpose: analysis-revision` 的运行控制问题只接受选项。正式提交不允许遗漏、越界或不合法的自定义项。Shell 审批可显示 `agentId,taskId,callId,command,cwd,reason,requestedScope`，下载审批显示 `url,path` 等字段；权限边界见 §3.2。

## 5. TypeScript 宿主参考

本节的 `id` 是宿主调用 ID，不是 HTTP 业务 `runId`。公开类型以[宿主模块入口](../../src/server/workflow/index.ts)为准。以下示例在调用方提供 `runStore` 与模型配置的上下文中使用；测试可注入替代的 `RunStore` 和模型函数。

### 5.1 组图与推进

`Graph.entry` 选择入口。节点用 `accept` 校验输入；Agent 的 `read` 解析并校验最终文本。节点返回具名 `outcome` 选择 `routes`；`next.target.input` 只传映射后的 JSON，不继承上游对话。`end` 结束宿主运行，不发布业务产物。

```ts
import {createDeepSeekClient, WorkflowHost, type Graph} from '../../src/server/workflow/index.ts';

const flow: Graph = {
  version: 'clarify-v1', entry: 'clarify',
  nodes: {
    clarify: {
      kind: 'agent', tools: ['ask_user'],
      prompt: '缺少必要信息时调用 ask_user。最终返回 JSON：{"brief":"…"}。',
      accept: input => typeof input === 'string' && input.trim().length > 0,
      read(text) {
        const value = JSON.parse(text);
        if (typeof value?.brief !== 'string' || !value.brief.trim()) throw new Error('无效简报');
        return {outcome: 'ready', brief: value.brief};
      },
      routes: {ready: {kind: 'next', target: {to: 'summary', input: ({brief}) => brief}}},
    },
    summary: {
      kind: 'control', accept: input => typeof input === 'string',
      run: brief => ({outcome: 'done', brief}),
      routes: {done: {kind: 'end'}},
    },
  },
};

const model = createDeepSeekClient({endpoint, apiKey, model: modelName});
const host = new WorkflowHost(runStore, model);
const {id} = await host.start(flow, '整理活动需求');
const state = await host.advance(id);
```

`start(graph,input,id?)` 保存初始记录，可由调用方提供唯一 ID；`advance` 才调度并返回等待态或终态。同一运行的并发 `advance` 共用一次推进。启动时复制节点、工具清单与连线；校验、映射和控制回调须是确定性的纯函数。改变图或回调语义时使用新版本，并为已有运行保留原定义。

### 5.2 回答、恢复与取消

`questions(id)` 返回活动运行中已提交且未回答的业务问题，不包含外部工具请求；其他分支仍在推进时也可查询。`answer` 只保存答案，不发起模型调用；同一问题只接受第一个成功提交的答案。工具批次的答案可乱序提交，全部落盘后原节点才可续接。`wait` 节点也使用该接口，以 `question` 定义问题，由 `read` 根据原输入和答案产生结果。

```ts
const [item] = host.questions(id);
if (item) {
  await host.answer(id, item.id, '周六下午');
  await host.advance(id);
}

// 进程重启后，旧宿主不再推进该调用。
const recovered = new WorkflowHost(runStore, model);
const snapshot = await recovered.restore(flow, id);
if (snapshot.status === 'running') await recovered.advance(id);
// waiting 状态继续使用 recovered.questions / answer / advance。
```

`cancel(id)` 提交取消后发出中止信号，迟到的模型结果和答案不能再推进。恢复使用原版本图和同一存储；模型结果不明时遵循 §3.1。

### 5.3 并行与动态 Agent

`fork.branches` 为每路提供连线和输入映射。分支用 `arrive` 汇合，不能直接 `end`；未到达的分支不阻挡其他分支执行。所有分支到达后，`join.input` 按派发顺序接收结果并计算后继输入。`dispatch.select` 返回 `{id,input}` 列表，只派发本轮存在且未删除的执行 Agent，使用相同的汇合规则。

`manage_agent(create)` 接受 `{action:'create',template,prompt,tools,scope}`。`template` 指向 `Graph.dynamic` 中的输入、结果与路由契约；`tools` 必须显式提供且是创建者权限的子集。`scope:'execution'` 实例须经 `dispatch` 才执行，`scope:'artifact'` 实例仅供调用方读取 `RunSnapshot.agents` 并组装产物。`manage_agent(delete)` 接受 `{action:'delete',id}`，只允许删除调用节点在本轮创建且无活动调用或汇合引用的实例。宿主保留历史，对同一节点调用重复提交相同工具请求时复用原结果。

### 5.4 快照、模型与外部工具

`RunStore.save(snapshot)` 原子提交整份快照，初始 `revision` 为 `0`，后续递增；成功才返回，拒绝表示未提交，适配器须先核对不确定的写入结果。`load(id)` 返回最近一次完整快照。保存失败时，`advance` 拒绝且不启动依赖未提交结果的后继；同一宿主可再次 `advance`，不重发已经取得结果的模型请求。每个调用只由一个宿主推进。快照可含提示词、模型上下文和用户答案，调用方负责授权、保护快照和发布正式产物，不直接将快照作为前端响应。

`createDeepSeekClient` 的 `onText` 是可选的累积文本预览，不是已提交结果。最终 `Completion` 返回回复或完整工具批次；错误类别见 [DeepSeek API 接入参考 §3](deepseek-api.md#3-流式响应)。宿主取得完整工具批次后才校验节点工具白名单与解析参数，不在解析流时执行工具。内建工具由宿主校验；外部工具的业务参数及权限由调用方的受信适配器校验。

文件工具、原生 Shell 和依赖下载由上层执行，宿主只记录请求。记录提交后，适配器经 `externalRequests(id)` 取得工具名和参数，校验后用 `answer` 回填实际结果。此接口与面向人的 `questions(id)` 分离；本服务的授权规则见 §3.2。
