# 双工作流接口与前端交接

本文供 HTTP 调用方与前端接入者使用，以[后端路由](../src/server/app.ts)为准；不描述页面布局或宿主内部节点。客户端接入边界见[设计文档总览](README.md)，组图与调度见[工作流调用参考](workflow-primitives.md)。

## 1. 绑定工作区与启动

服务监听 `127.0.0.1`，只接受本机 Host 和同源浏览器请求；写请求须使用 `Content-Type: application/json`。以下路径均相对于 `/api`，错误返回 `{error}`。路径中的 ID 按单个路径段使用 `encodeURIComponent` 编码。

| 请求 | 作用与结果 |
|---|---|
| `GET /workspaces/directories?path=…` | 返回 `200 {path,parentPath,directories}`。子目录为按名称排序的 `{name,path}` 数组，不包含普通文件、链接或文件内容。省略 `path` 或传空字符串时列出主目录，主目录的 `parentPath` 为 `null`。 |
| `POST /workspaces`，`{"path":"…"}` | 绑定当前相对路径所指的可写目录，返回 `201 {workspaceId,path,gitReady}`；响应的 `path` 是服务端规范化绝对路径。目录身份变化需要重新绑定。`gitReady` 只表示可取得 Git 基线，不表示工作区通过了启动时的清洁检查。 |
| `POST /workspaces/:ws/specs`，`{"markdown":"# 项目规格\n…"}` | 导入为工作区内的独立规格，返回 `201 {specRef:{specId,version}}`。不要求先运行需求分析。 |
| `POST /runs`，`{"workspaceId":"…","kind":"analysis","input":{"text":"排班工具","autoExecute":false}}` | 返回 `202 {runId,status,graphVersion}`。默认止于规格发布。普通目录可分析，自动联动还须满足执行前提。 |
| `POST /runs`，`{"workspaceId":"…","kind":"execution","input":{"specRef":{"specId":"…","version":1}}}` | 从指定规格启动。执行需 Git 工作树根目录、有提交的本地分支，以及无未提交的项目变更；工作流元数据 `.weave/` 不计入脏文件。服务拒绝含未审核本地 Git 配置的仓库。 |
| `POST /runs/:id/handoff`，`{}` | 重试已选择联动的交接。返回 `{status:"started",runId}` 或 `{status:"failed",error}`。重复成功交接返回同一个下游运行，不重复发布规格。 |

浏览和绑定共用服务账号主目录（`os.homedir()`）的路径边界。导航和绑定使用浏览响应提供的相对路径，查询参数应进行 URL 编码；空字符串表示主目录。服务拒绝绝对路径、盘符路径、UNC 路径、父级穿越、符号链接和 Windows 目录联接；目录不存在返回 `404`。空目录仍可绑定，既有绑定不受新路径规则影响。

默认分析图 `analysis-default-2` 依次完成需求澄清、设计群聊、草案、独立审查群聊和最终裁决。简单需求每场讨论一个议题，两位顾问依次发言一轮。复杂需求每场最多四个议题，每议题最多三轮，每轮至少两位顾问。每次点名计一轮，末轮存在需要用户决定的分歧时进入问答。模型读取当前轮发言及已定事项，完整发言保存在会话。已创建的运行和自定义图使用各自保存的图版本。

默认分析图首次审查退回后自动定向修订一次。第二轮起，每次退回均需用户选择追加一轮或结束分析。退回草稿在 `conversation.draft` 中可读，剩余阻塞项见公开审查裁决。结束分析后，状态为 `completed`，阶段为 `reviewing`，草稿仍可查看。审查通过后可在 `.weave/specs/<specId>/<version>.md` 读取正式规格。执行启动时核验规格摘要并固定正文。外部修改已登记的文件会导致 `409`，可将修改稿重新导入取得新的 `specRef`。

## 2. 轮询、答复与交付

`GET /runs/:id` 返回 `runId,workspaceId,kind,status,phase,revision,round,graphVersion`，以及已产生的 `specRef,handoff,mergedCommit,review,error`。`status` 表示是否仍可推进，`phase` 表示正在做的业务；轮询结果不是 token 流。`waiting` 时读取问题，`running` 时也可查询已经提交的待答项。`interrupted` 表示无法确定外部操作或模型调用结果：检查现场后决定是否新建运行，后端不自动重放。

`round` 是本次规格返工或代码修复的轮次，不是单个议题的发言轮数。需求分析的 `phase` 为 `clarifying`、`discussing`、`reviewing` 或 `published`；任务执行的 `phase` 为 `planning`、`executing`、`merging`、`merged_pending_review`、`repairing` 或 `delivered`。

`GET /runs/:id/questions` 返回待答数组。`POST /runs/:id/questions/:qid/answer` 接收 `{"answer":"业务答复"}` 或针对 `tool_approval` 的 `{"answer":{"allow":true}}`（`false` 表示拒绝）；成功返回 `204`，重复答复返回 `409`。`POST /runs/:id/cancel` 传 `{}` 停止后续调度，不回滚已合入的文件。

执行因模型网关 HTTP 400 或 524 失败且存在可重试的模型检查点时，`GET /runs/:id` 返回 `canResume: true`。用户可调用 `POST /runs/:id/resume` 重试该模型请求。已完成的步骤、工具结果和审批从记录恢复。重新请求模型可能产生额外费用。

历史运行若在返工编排阶段因缺少 `task` 文本而失败，且已保存的编排结果包含可用的 `prompt` 职责，也会返回 `canResume: true`。同一接口从已保存的编排结果继续。独立审查的 `issues` 记录触发返工的阻塞项，`suggestions` 记录非阻塞建议。

`phase: published` 表示需求规格已通过审查，即使自动联动失败也有效。`phase: merged_pending_review` 表示用户工作区已有代码，**不代表验收通过**。只有 `status: completed` 且 `phase: delivered` 才表示交付；`review.reviewedCommit` 标识受审版本。仓库根目录声明的 Node 测试脚本、Cargo 或 Go 测试还需对应命令的实际成功记录。必要检查未通过、缺少证据或用户在审查期间修改代码，不得展示为成功交付。

### 需求会话、答题与续跑

需求会话历史：`GET /analysis-sessions` 返回 `[{workspaceId,path,runs:[{id,text}]}]`，新会话在前。`GET /workspaces/:id` 校验目录身份并返回绑定信息；目录不可用时仍可从运行接口查看已有记录。`conversation` 的 `discussion[].order`、`questions[].order` 与 `answerOrder` 是同一 SQLite 顺序中的位置，用于交错展示，不是时间戳。

需求主持人的 `ask_user` 使用 `{question,items:[{question,options:["A","B"]}]}`。`POST /runs/:id/questions/:qid/draft` 保存 `{index:0,answers:[null]}`，数组与题目等长。答案使用从零起算的 `{option:0}` 或 `{custom:"其他方案"}`，其中 `purpose: analysis-revision` 的运行控制问题只接受选项。提交到 `answer` 接口时 `answer` 为同样的完整数组。遗漏、越界或不合法的自定义项返回 `422`。执行授权及旧问题沿用各自的格式。`POST /runs/:id/resume` 传 `{}` 续跑已取消的需求会话。已完成步骤直接从记录恢复，模型请求结果未知时进入 `interrupted`。

## 3. 图与角色编辑

`GET /runs/:id/graph` 返回 `graphVersion,revision,maxRoundsPerTopic,nodes,edges,agents,instances`。`nodes` 包含 `id,kind,agentId?,state`，`edges` 用 `from,to` 引用节点；固定边的 `outcome` 标记通过、打回等流转原因，`agents` 包含 `id,role,prompt,task`。`instances` 区分同一模板在不同轮次的实际模型调用；不返回私有消息。外层固定节点和连线表示必须经历的阶段，任务边表示前置结果依赖，群聊往返边可用于点名。

保存时以所读图为基线，增删改 `nodes,edges,agents`，连同 `maxRoundsPerTopic,sourceRunId,sourceRevision` 提交到 `POST /graph-versions`。`201 {graphVersion}` 是新版本；当前运行不变。`409` 需重新读取源修订；`422` 表示未知角色、失效引用、任务成环或缺少强制关口。新运行在 `POST /runs` 顶层传 `graphVersion` 显式使用该版本，图版本不能跨工作区或工作流类型复用。

## 4. 原生 Shell、测试与恢复

执行 Agent 通过专属 Git 工作树改代码，独立审查者在受审提交的另一工作树运行测试。受控文件工具拒绝越界路径、符号链接、特殊文件、`.git` 和 `.weave`。Git 内部操作使用固定参数并禁用钩子。汇总者先在工作树内处理可解决的文件冲突；仍需人工决策时，问题中会给出工作树位置。临时工作树可能含未交付的证据或冲突，使用 `git worktree list` 核对后再清理，不要把取消当作清理或回滚。

Shell **没有沙箱**。Shell 审批问题提供 `agentId,taskId,callId,command,cwd,reason,requestedScope` 和风险提示，供调用方原样展示。执行、测试以及重试命令均须单次批准；批准后命令以服务进程用户的身份执行，能访问工作区外文件和网络。精简环境变量、限制输出和超时不构成隔离。拒绝仅返回工具错误，不执行命令。内建 `fetch_dependency` 的审批问题包含 URL 和目标路径，同样要求单次批准，只接受 `WEAVE_DEPENDENCY_ORIGINS` 中显式列出的 HTTPS 源，不跟随重定向；该策略不限制原生 Shell。

SQLite 保存与运行关联的节点快照、回答、工具结果及操作意图；重启使用同一 `DATA_PATH`。一个数据库同一时间只供一个后端进程推进。已知结果从检查点恢复；若发现有意图但无确切结果的命令，运行进入 `interrupted`。工作树分支、提交或用户文件与预期不符时不强制覆盖。
