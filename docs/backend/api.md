# 本地服务接口参考

本文说明浏览器调用约定、返回结构和错误语义。逐项路径由 [HTTP 接口表](../../packages/http/README.md#本机-api)维护，业务与运行语义由 [Core](../../packages/core/README.md)提供，调度和存储见[后端设计](backend-design.md)。

## 1. 身份与版本

浏览器同源访问 `/api/v1/session`。后续请求带会话 Cookie，非 GET 请求还需携带 `X-Weave-CSRF`。

桌面版由 Electron 主进程代理同一套接口：页面来源固定为 `weave-app://app/`，主进程只在私有内存保存 `weave_session`，页面 `GET /api/v1/session` 只取得 `csrf`，其余请求由代理补 Cookie 并按允许列表转发。桌面 Host 以 `auth: 'bridge'` 启动，还要求主进程经私有 IPC 下发的内部凭证头（`x-weave-desktop-token`）；该头不属于公开 API，普通 Web 实例忽略它，仍只接受会话 Cookie 与 CSRF。凭证错误返回 `403` 与 `BRIDGE_AUTH_REQUIRED`；代理不可达或会话建立失败时页面收到 `503` 与 `code: HOST_UNAVAILABLE`，不产生业务写入。代理路径、请求头与流式规则见[桌面应用](../../apps/desktop/README.md#通信与代理)。

旧版写命令、仓库初始化、首次提交和应用交付要求 `Idempotency-Key`，超时重发时保持原键和载荷。工程路由直接执行操作，不按此键重放回执。启动工程运行后若响应丢失，先刷新运行列表核对结果，重复提交可能创建多次运行。

编辑资源时校验 `expectedVersion`。创建工作流时的 `value` 包含名称、图与可选布局。启动传入 `workflowId`、`workspaceId` 和 `inputs`，可用 `version` 校验当前工作流版本。服务端从当前目录固定本次运行使用的资源。

| 操作 | `expectedVersion` 来源 |
| --- | --- |
| 编辑资源、授权、初始化仓库 | 对应资源的 `version` |
| 运行控制、调整 Shell 策略、重新运行、应用交付 | 运行的 `version` |
| 草稿、正式回答、Shell 决定 | 待办的 `revision` |
| 核对外部效果、处理导出 | 对应操作或导出记录的 `version` |

## 2. 查询与等待

[公开类型](../../packages/contracts/README.md)中的 `Summary` 描述列表项，`Snapshot` 提供展开图、待办、允许动作和结果。普通问答的回答以问题标识为键，选择项用选项标识。草稿与正式提交分离。节点报告按调用 ID 与游标查询。

`Snapshot.usage` 汇总本次运行的业务和总结请求。`input`、`output`、`cachedInput` 只累计已知值，`incomplete` 和 `cacheUnknown` 分别标记输入输出和缓存统计缺失。

`usage.context` 取最近一次有估算的请求，`value` 是估算输入，`window` 是有效窗口，`occupancy` 为两者的比值。`input` 在这个子对象中表示扣除输出预留和安全余量后的可用输入预算。

`stream.delta` 事件的 `payload.invocationId` 关联角色调用。`payload.payload.publicSpeaker` 仅随被点名且未配置工具的参与者业务正文发送，提供 `role`、`nodeInvocationId`、`discussion` 和 `topic`。流式片段只供临时预览，正式发言以 `discussion.speech` 为准。重连时按[事件游标](../../packages/http/README.md#本机-api)补读并刷新快照。

## 3. 失败与重试

参数错误返回 400，来源与授权错误返回 403，缺失资源返回 404，版本、幂等、工程占用或工程路径冲突返回 409，锁工具不可用返回 503。响应中的 `code` 标识原因，`currentVersion` 可用时指出服务端版本。工程锁竞争为 `PROJECT_BUSY`；目录权限不足、锁工具不可用、路径被替换与清单身份不符分别为 `PROJECT_LOCK_PERMISSION`（403）、`PROJECT_LOCK_UNAVAILABLE`（503）、`PROJECT_PATH_CHANGED`（409）与 `PROJECT_IDENTITY_MISMATCH`（409），失效或过期的页面句柄为 `PROJECT_LEASE_INVALID`、`PROJECT_LEASE_EXPIRED` 或 `PROJECT_LEASE_MISSING`。状态命令成功只表示已受理。运行的最终状态从最新快照读取。界面重连见[浏览器同步](../reference/browser-sync.md)。

桌面 Host 在退出准备与停止期间会冻结新的外部写请求：非安全方法返回 503 与 `code: HOST_STOPPING`，读取、只读校验与预览、已接收的有限请求和既有事件流继续收尾。页面收到该错误时应停止发起新写入；退出被取消后 Host 恢复接收写入。冻结范围与内部检查点写入见[桌面 Host 退出与通知意图](#14-桌面-host-退出与通知意图)。

## 4. 规格和导出

设计规格通过工作区 ID、规格 ID 和版本定位。导入、查阅、重试以及保留用户文件的命令见 [Core 规格和交付](../../packages/core/README.md#规格和交付)。`artifact.changed` 提醒重新读取导出状态，不推进运行事件游标。

## 5. 交接与报告

启动时可显式传入 `handoff` 绑定目标工作流版本和两端的设计规格端口。成功后快照包含新运行 ID，失败时保留原因。约束见 [Core 自动交接](../../packages/core/README.md#自动交接与公开快照)。报告可同时按节点调用和角色调用过滤，`after` 为过滤后的条目偏移量。

## 6. 模板校验与权限

图中的 `template` 可以配合 `version` 引用仍在目录中的角色旧版。省略版本时以启动时目录为准。模块角色通过表单的 `resource` 标识，保存前校验其存在和模型能力，启动时再检查凭据及授权。重复导入运行结果、内部任务阶段或带未声明字段的内置模块会被拒绝。撤权与检查点不兼容分别报告。

## 7. 外部操作核对

依据运行快照中操作的 `canReconcile` 判断是否允许[终态和历史子图补证](../../packages/core/README.md#终态和历史子图补证)。仍在等待核对的活动调用使用交互回答入口。说明与实测结果分别保存。只有重新核验取得可靠结果时才能改变未知状态。

## 8. 运行中断与重新运行

`model_interrupted` 待办返回原因代码、角色和请求额度，若存在对应请求还会提供请求标识及已上报用量。第一题选择“重新请求”或“结束调用”。第二题可通过 `text` 指定从 1 到 `details.maxOutput` 的十进制整数。重新请求使用最近完整步骤，新额度只在这次调用内生效。中断前的片段不作为下一次工具输入。

`POST /api/v1/runs/:id/rerun` 为 `actions` 包含 `rerun` 的失败运行创建新运行。原运行必须保留输入，且没有未决清理和未知外部效果。新运行按当前目录解析工作流、工作区和资源，沿用原交接配置并重新校验。已完成的外部操作也可能再次发生。重跑预览的 `changes` 额外列出 `skills`、`mcpTools`（`服务别名/原始工具名`）与 `mcpGrants`；MCP 绑定、目标、工具目录或加载方式变化会把对应工具列入 `mcpTools`；工作区变化时 `changes.workspace` 包含 `skills`、`mcpBindings`、`mcpGrants` 与 `mcpExceptions`。

## 9. Shell 授权

`shell_approval` 携带实际预检命令、目录、解释器、执行方式和超时。通过 `POST /api/v1/interactions/:id/answer` 发送 `decision`，取值为 `approve`、`reject` 或 `approve_run`。依次表示仅允许本次、拒绝、允许本次及本运行后续命令。该类型不接受草稿，不能仅提交普通 `answers`。已排队的其他命令仍需单独处理，关闭弹窗不产生决定。

`PUT /api/v1/runs/:id/shell-policy` 使用运行版本修改 `mode`，可取 `ask`、`allow` 或 `workspace`。分别表示逐次询问、运行免审批和跟随工作区。`shell.override` 是本次运行的设置，`shell.effective` 是实际策略。工作区 `deny` 优先。设置覆盖该根运行及其子图，重启保留，交接与重新运行另起作用域。

`PUT /api/v1/workspaces/:id/grants` 发布完整 `grants`，省略项取默认值。修改 `shell` 时需保留其他工具策略。收到 `workspace.policy` 时刷新工作区和运行快照。

## 10. 仓库和受审文件

`GET /api/v1/workspaces/:id/git` 返回仓库根目录、分支、HEAD、变更与暂存文件。`missing` 表示无仓库，`unborn` 表示无首次提交，`ready` 表示已有基线。位于仓库子目录时返回 `WORKSPACE_NOT_REPOSITORY_ROOT`。

仅当响应含 `action` 且用户确认时，向同一路径发送 POST 请求。正文使用 `expectedVersion`、`kind` 和 `confirmation`，后两项分别取自 `action.kind` 和 `action.confirmation`。

`init` 只创建仓库。`initial-commit` 基于当前暂存区创建首次提交，允许空树，不会自动暂存文件。仓库、分支或暂存状态改变导致 `GIT_STATE_CHANGED` 时，重新查询并再次确认。

[交付查询](../../packages/core/README.md#受审交付)读取已通过审查的提交。单文件路径使用仓库内相对路径，拒绝空段、`.`、`..` 和 NUL。读取和单文件下载限 8 MiB 以内的普通文件，符号链接和子模块仅列出条目。含 NUL 或无法按 UTF-8 解码时 `text` 为 `null`。

交付读取与预览不只支持 SQLite 中的运行：当运行只存在于已知工程工作区的 `.weave/runs` 文件时，服务按工程目录的外部清单定位运行文件并使用快照中的交付基线；工作区必须仍是该工程的当前工作区且目录可用，否则按 `WORKSPACE_REVOKED` 等既有原因失败。运行控制、交互回答与快照事件仍只对 SQLite 中有记录的运行可用；文件历史运行的应用请求同样核对当前工作区、基线根目录与 Git 状态。

预览仅接受可解码的 `.htm` 和 `.html` 文件。响应设置沙箱和内容安全策略，仅放行内联样式、数据图片与数据字体。工作台通过 `sandbox=""` 的 iframe 嵌入预览，脚本与表单提交被禁用。

## 11. 应用到当前分支

应用前核对交付概览的 `currentBranch`、`currentHead` 与 `sha`。只有明确确认后才向 `POST /api/v1/runs/:id/delivery/apply` 发送 `confirmed: true`、`expectedVersion`、`expectedBranch`、`expectedHead` 和 `reviewedSha`。分支使用完整引用，提交使用完整 SHA。成功响应包含 `branch`、`before`、`sha` 和 `merged`。收到 `delivery.changed` 后重新获取概览。

| 概览的 `applyError` 或写入冲突 | 含义 |
| --- | --- |
| `WORKSPACE_READ_ONLY`、`BRANCH_REQUIRED` | 工作区不可写，或没有已提交的当前分支 |
| `CURRENT_BRANCH_MOVED`、`DELIVERY_BRANCH_MOVED` | 当前分支或 HEAD 与确认时不同，或交付分支已偏离受审提交 |
| `DELIVERY_BRANCH_CHECKED_OUT`、`ALREADY_APPLIED` | 正在交付分支上，或当前历史已包含受审提交 |
| `GIT_OPERATION_IN_PROGRESS`、`DIRTY_WORKTREE` | 有未结束的 Git 操作，或仓库存在变更，包括未忽略的未跟踪文件 |
| `UNSUPPORTED_GIT_INDEX`、`SHALLOW_REPOSITORY` | 索引含跳过检查的条目，或仓库为浅克隆 |
| `FAST_FORWARD_REQUIRED` | 当前 HEAD 不是受审提交的祖先 |

应用只允许快进，不会自动暂存、贮藏或推送。若返回 `GIT_RESULT_UNKNOWN`，先核对现场，再按[仓库写入边界](backend-design.md#4-执行目录)处理。

## 12. 工程、资源库与连接测试

工程路由以 `/api/v1/projects` 开头，由 [@weave/http](../../packages/http/README.md#工程与仓库路由)挂载；[Projects](../../packages/projects/README.md) 管理工程生命周期、资源和运行表单，[Core](../../packages/core/README.md#工程目录与工程-api) 负责启动运行和查询历史，路径和请求形状以[HTTP 接口表](../../packages/http/README.md#工程与仓库路由)为准。工程目录、本机状态和迁移行为见[工程与欢迎页](../guides/projects.md)。

工程根目录由跨进程锁保护。目录迁移或重新打开到新路径时，本机工具授权恢复默认，`mcpBindings`、`mcpGrants` 与 `readOnlyMcpExceptions` 清空，已有 `disabledSkills` 保守保留；角色文件只保存逻辑绑定。`POST /projects`、`POST /projects/open` 的 body 可带页面会话标识 `session`，成功后 `ProjectInfo.leaseId` 返回该编辑会话句柄；`POST /projects/:id/lease` 为刷新或深链接重新登记（body `{owner}`），`POST /projects/:id/lease/renew` 按 `{leaseId}` 续约，`POST /projects/:id/close` 携带 `{leaseId}` 只释放该句柄。没有提供句柄的旧关闭请求不释放其他持有者；没有提供 `session` 的旧打开与写入只使用本次操作期间的临时锁。另一窗口或进程持有工程锁时，打开、写入、运行启动、目录迁移和恢复返回 409 `PROJECT_BUSY`。

`GET /projects/recovery` 返回本机待处理恢复列表，条目包含 `projectId`、可选 `name`/`path`、原因码 `code` 与 `message`；`POST /projects/recovery/retry` 可按 `{projectId}` 或全部重试，返回最新列表。被占用、路径失效或清单不匹配的工程在待处理期间不调度运行、不写运行镜像、不改写任务状态；解除后重试重新校验工程身份、资源版本与待核对操作，成功后同一运行只恢复一次。运行引用覆盖终态、检查点与镜像写入，等待审批、暂停或未核对外部操作时保留；关闭页面只释放编辑引用。

桌面端“在文件管理器中显示”使用只读查询 `GET /projects/:id/reveal`：`kind=project` 返回工程真实目录；`kind=run` 配合 `runId` 只返回工程 `.weave/runs/` 内存在的运行镜像；`kind=delivery` 配合 `artifactId` 只返回属于该工程且状态为 `written`、`kept`、`copy` 或 `conflict` 的本机文件。越界、缺失或虚拟交付项分别返回 `REVEAL_NOT_LOCAL`、`REVEAL_PATH_NOT_FOUND` 或 `ARTIFACT_NOT_FOUND`，`kind` 与标识非法返回 `INVALID_ARGUMENT`；该路由只供桌面主进程调用，主进程仍会再次核对清单身份、真实路径与文件存在后再交给系统文件管理器，Git 受审文件继续通过下载取得。

资源库接口 `GET /projects/:id/library/agents` 和 `/modules` 合并工程、用户全局与内置资源，返回作用域、版本和引用位置。`import` 把内置/全局角色复制到工程，`publish` 把工程角色发布为全局或追加版本；`id`、名称与版本冲突分别返回 `AGENT_EXISTS`、`NAME_CONFLICT`、`GLOBAL_EXISTS`、`VERSION_CONFLICT` 或 `BUILTIN_READ_ONLY`。删除被引用工程角色返回 `AGENT_REFERENCED`，带 `replacementId` 时重写受影响工作流后再删除。`ProjectInfo.missing` 每次读取重新计算角色、模型、凭据、模块和模型工具能力问题；依赖缺失允许保存为草稿，启动运行前严格校验。

`GET /projects/:id/library/agents` 的每个条目还带 `value`，为当前版本的 `AgentDefinition`，供编辑器使用。工程角色定义支持 `inputs`、`outputs`、`agentManage` 和 `graphEdit`；`POST /projects/:id/agents` 与 `PUT /projects/:id/agents/:id` 校验并保存这些字段。Agent 节点端口由角色定义推导，输入/输出的必填、默认值和保留名规则见 [Core Agent 段落](../../packages/core/README.md#agent-定义与节点端口)。

成员管理和图编辑的工具列表、作用域及错误码见 [Core 成员管理](../../packages/core/README.md#成员管理动态执行与图编辑)。图编辑的设计取舍见[运行时图编辑决策](../../.agents/notes/implemented/feature/2026-12-17-runtime-graph-editing.md)。

`GET /api/v1/tool-library` 返回 `{basePrompt, groups, tools}`。条目包含来源限定 ID、名称、分组、描述、参数 Schema、启用条件、生成指导和适用的动态示例。

`POST /api/v1/projects/:id/prompt-preview` 接收 `{definition, graph?, nodeId?}`。预览节点时提交节点所在层的图及 ID，服务端校验记忆授权边并按节点覆盖解析模型和工具。响应包含 `{sections, system, environment, tools, warnings}`，基于静态可判定的工具集合，使用现有会话校验与响应脱敏。对当前工程策略禁止或需要确认的工具附加提示。定义包含 `skills` 或 `mcp` 时，响应还返回 `skillCatalog`、`mcpCatalog`、`initialTools`、`catalogRevision` 与 `estimatedInput`；缺失、禁用和未授权的能力写入 `warnings`，`initialTools` 列出首轮会绑定的内置工具和角色能力工具，`estimatedInput` 为系统消息、工具定义和环境材料的近似输入 Token 数。

工程模块接口位于 `/projects/:id/modules`：`GET/POST` 列表与创建，`GET/PUT/DELETE /:moduleId` 读取（可带 `?version=`）、保存新版本与删除；POST body `{value, id?, note?}`，PUT body `{value, expectedVersion, note?}`。新模块必须包含有效入口/出口图，公开端口由 `endpoints` 推导；`value` 只接受 `name`、`description`、`graph`、`layout`。`LibraryModule` 增加 `versions`、`inputs/outputs` 和 `editable`；`ProjectInfo` 通过 `moduleHistory` 提供模块历史。

`ProjectInfo.workflows` 每个工作流只包含一条记录。`GET /projects/:id/workflows/:workflowId` 和对应的 `/form` 始终读取当前内容，忽略 `?version=`。PUT 使用 `expectedVersion` 校验并发修改，成功后覆盖工作流并递增内部修订号，冲突返回 409。

`POST /projects/:id/runs/:runId/save-module` 把运行中的图另存为工程模块，请求体为 `{name, description?, nodeInvocationId?}`，返回新建的 `Resource<ProjectModule>`。带 `nodeInvocationId` 时定位该节点槽的子帧并保存其当前图（含运行时图编辑结果）；省略时保存根图。保存复用模块创建校验，只新增模块资源，不修改原工作流或模板；节点槽不存在返回 `NODE_INVOCATION_NOT_FOUND`，槽位没有子帧返回 `NO_CHILD_FRAME`。

运行快照的公开帧带可选的 `policy` 与 `edits`：`policy` 是该帧从模块或父帧继承的管理限制，`edits` 是运行时图编辑的记录列表（编辑者、节点槽、前后数量、增删改节点与边）。轨迹包含 `graph.edit` 与 `team.created`、`team.assigned`、`team.running`、`team.waiting`、`team.completed`、`team.stopped`、`team.failed`、`team.removed` 事件。Agent 执行模块的确认交互 `execution_preview` 在 `details` 中提供 `summary`、可选 `taskDocument`、`members`、`agents`、`tools`、`dependencies` 与 `confirmations`；通过普通交互回答提交“批准”或“取消”，见[Agent 执行](../../packages/workflow-modules/docs/agent-execution.md#3-执行前预览与确认)。

运行摘要的 `version` 表示快照版本，`workflowVersion` 表示启动时的工作流版本。运行历史按工作流名称展示，不显示修订号。

运行轨迹接口 `GET /projects/:id/runs/:runId/trace` 支持 `after`、`limit`、`node`（节点槽 ID）、`invocation` 与 `evidence` 查询，返回 `{entries, more, next}`；单页最多 500 条，客户端以 `next` 作为下一页 `after` 增量读取全部记录。实时运行沿用 `/runs/:id/events` 事件流并按 `lastEventSeq` 补读；只存在于 `.weave/runs` 的历史运行没有事件流，只能读取快照与轨迹。

运行快照的 `memoryPools` 数组按 `frameId` 与 `nodeId` 标识池，包含配置、`count`、`chars` 和脱敏后的 `entries`。该信息适用于运行与历史画布，包含未写入的空池。写入回执键属于运行检查点。

局部重跑接口 `POST /projects/:id/runs/:runId/rerun-preview`（body `{slotId, only?, inputs?}`）与 `POST /projects/:id/runs/:runId/rerun`（body 另加 `expectedVersion`）。两者共同规划：`slotId` 定位根帧节点槽，`only` 只试跑目标并跳过后代。预览返回 `reusable`、`reset`、`skipped`、`upstream`、`inputs`、`input`、`issues`、`changes`、`operations` 与 `executable`；阻塞问题包括 `RUN_ACTIVE`、`MISSING_INPUT`、`INVALID_INPUTS`、`MISSING_FILE`、`UNRESOLVED_OPERATION`、`FEEDBACK_PARTIAL_RERUN`、`WORKSPACE_REVOKED` 与 `INVALID_DIRECTORY`，`changes` 与 `operations.repeated` 只作提示。执行成功返回 `Summary & {runId}`，新运行的 `rerunOf` 记录原运行与目标槽，标题和 `rerun.created` 轨迹标明重跑来源；版本不匹配返回 409，存在阻塞问题时以首个问题的 `CODE: message` 失败且不创建运行。完整规则见[局部重跑决策](../../.agents/notes/implemented/feature/2026-12-18-run-node-rerun.md)。

`POST /projects/:id/validate` 支持 body `{graph, mode?, workflowId?}`；带 `workflowId` 且 `mode` 为 `run`（缺省）时遍历工程工作流、工程模块与子图检测调用环，错误为 `WORKFLOW_RECURSION <名称 (id)> -> ...`；`#draft` 模式跳过。工作流保存仍为 draft，启动运行和浏览器“校验”可触发递归检查；`call` 节点按当前工作流解析，忽略旧配置中的 `version`。目标删去已连接的端口时由端口校验报错。校验还返回 `{valid, issues, warnings}` 列出根图 Agent 节点的技能与 MCP 绑定问题；校验只读已缓存目录，不启动服务或建立远端连接，未缓存或过期目录作为问题或警告。`POST /projects/:id/runs` 在创建运行前对必需能力做同样预检，必需能力缺失、禁用、未授权或目标不匹配时返回 400 且不创建运行；显式 `skillSelections` 参与检查。

`POST /api/v1/providers/:id/test` 对指定模型发送一次最小请求。缺少凭据返回 HTTP 200 的 `{ok:false, code:'MISSING_CREDENTIAL', requestSent:false}`；失败码包括 `AUTH_FAILED`、`MODEL_OR_ADDRESS_NOT_FOUND`、`ADDRESS_UNREACHABLE`、`CAPABILITY_MISMATCH` 和 `PROVIDER_ERROR`。响应只包含固定中文说明，不含上游错误正文或凭据。

模板升级使用两个工程路由。`GET /projects/:id/upgrade-preview` 只读比较清单模板版本、当前模板、工程资源与旧模板快照，返回 `projectId`、可选 `templateId`/`templateName`、`fromVersion`/`toVersion`、`outdated`、`state`（`no-template`、`template-missing`、`current`、`upgrade-available`、`unavailable`）、`legacyAvailable`、`canApply`、可选 `reason`/`message`、`resources`、`skipped` 与 `summary`。`resources` 只列模板声明的同名资源，每项包含 `kind`（`agent`/`workflow`）、`id`、`name`、`status`（`current`/`upgradeable`/`custom`）、`currentVersion`、`upgradeableFields`、`customFields` 与 `fields`；字段差异带 `field`、`status`、工程当前值 `before`、当前模板值 `after` 和可选旧模板值 `legacy`。工程已删除的模板资源与模板未声明的工程资源分别以 `missing`、`extra` 写入 `skipped`，不作为新增或删除目标。无模板、模板缺失、已是最新或版本高于当前模板时仍返回 200 和只读状态；已是最新时 `resources` 为空。缺少旧模板快照且工程内容与当前模板不同时返回 `unavailable` 与 `reason:'LEGACY_SNAPSHOT_UNAVAILABLE'`，差异全部按自定义保留。

`POST /projects/:id/upgrade` 接收可选 `{expectedVersion}`，其中 `expectedVersion` 是预览时的清单模板版本（不是工作区版本）。成功返回 `{projectId, applied, noop, fromVersion, toVersion, manifestUpdated, changes, preserved, skipped}`：`changes` 列出新增资源版本（`kind`、`id`、`fromVersion`、`toVersion`、`fields`），`preserved` 列出保留的自定义字段。只为仍等于旧模板值的同名字段写入当前模板值；自定义字段、已删除的模板角色和额外工程资源保持不变。变更的 agent 追加版本历史，变更的 workflow 保留升级前版本；清单同步更新模板版本、名称与 `updatedAt`。`expectedVersion` 与当前清单模板版本不符返回 409 `VERSION_CONFLICT` 和 `currentVersion`；模板不在当前模板目录返回 404 `TEMPLATE_NOT_FOUND`；工程没有模板、模板版本高于可用版本或缺少旧快照且存在无法确认来源的差异返回 400 `TEMPLATE_UPGRADE_UNAVAILABLE`；请求体为数组返回 400 `INVALID_REQUEST`，`expectedVersion` 不是非负整数返回 400 `INVALID_NUMBER`。已是目标版本或没有可应用内容时返回 200 与 `noop:true`，不写资源版本或清单；写入失败回滚已写文件。

## 13. 能力库、技能与 MCP

能力库接口沿用[身份与版本](#1-身份与版本)、会话、CSRF、`no-store`、4 MiB JSON 请求限制和响应脱敏。Skill 配置使用 `version`/`expectedVersion`，技能正文使用 `digest`/`expectedDigest`，目录使用 `revision`。`skillKey` 是服务端对 `source` 与 `id` 的不透明 URL 安全编码，仅用于寻址；服务端仍校验工程归属、来源和写入能力。

Skill 路由位于 `/projects/:id/library/skills`：`GET` 返回 `{revision, complete, items, diagnostics}`，可按 `source` 与 `query` 过滤；`POST /scan` 强制重新扫描；`GET /:skillKey` 返回元数据、正文（不含 frontmatter）、文件清单、摘要和 `writable`；`GET /:skillKey/file?path=` 读取受限文本（`SKILL.md` 返回正文）；`POST` 新建与 `PUT /:skillKey` 编辑都接收含 frontmatter 的完整 `SKILL.md` 内容并按摘要校验；`POST /import-preview` 与 `/import` 完成导入预览和确认；`GET /:skillKey/references` 返回角色版本、工作流节点和活动运行引用；`DELETE /:skillKey` 需提供 `expectedDigest`，存在角色、工作流节点或活动运行引用时返回 409 `RESOURCE_REFERENCED` 并保留技能。`GET /skill-roots` 返回本机自定义根和版本，`PUT /skill-roots` 用 `expectedVersion` 保存 `alias`、`path` 数组。目录不完整时保留可验证条目并返回诊断；来源缺失、同名冲突、路径越界、内容变化和版本冲突分别以 `SKILL_*` 错误码报告。

MCP 路由位于 `/mcp/servers`：`GET` 返回配置摘要、状态、目录缓存时间、指纹和修订值，不自动建立连接；`POST` 保存配置并默认停用；`GET/PUT/DELETE /:connectionId` 读取、按版本更新和删除配置。`POST /probe` 接收 `draft` 或 `connectionId`，要求 `confirmed: true`，返回 202 和操作标识；`POST /:connectionId/enable` 同样要求确认，`disable`、`restart`、`refresh` 接受 `expectedVersion` 并返回 202。`GET /mcp/operations/:operationId` 返回 `{operationId, status, result?, error?}`，直至 `completed` 或 `failed`；探测结果包含 `connected`、`listed`、`tools`、`truncated` 和关闭结果。`GET /:connectionId/tools` 只返回最近缓存目录、完整性与过期标志，不隐式重连；`/:connectionId/references` 列出引用该连接的工程与绑定别名；`/:connectionId/diagnostics` 按 `after`/`limit` 截取当前状态中的脱敏诊断，不保存历史诊断流。凭据接口 `GET /mcp/credentials` 只返回引用名、已配置状态和版本，`PUT /mcp/credentials/:ref` 写入密钥，`DELETE` 删除引用；密钥不回显到响应、事件或日志。

工程工作区的扩展字段为 `disabledSkills`、`mcpBindings`、`mcpGrants` 和 `readOnlyMcpExceptions`。服务端按资源标识和版本约束校验这些字段，保存旧客户端省略的字段时保留原值，显式空集合表示撤销。角色 `AgentDefinition` 的 `skills` 与 `mcp` 数组保存来源键、调用模式、工具选择和必需性；旧角色缺省等价于空数组，不会自动获得新权限。`POST /projects/:id/runs` 可额外传 `skillSelections: [{nodeId, source, id}]`，只作用于根图 Agent 节点且不并入 `inputs`；选择结果绑定本次运行，必需的手动技能未选择、目标不是根图 Agent 节点或绑定不存在时启动校验失败。

能力库能力路由的写动作（含 `PUT /skill-roots`）接受 `Idempotency-Key`：同一会话、路由与键在成功响应后重放返回原状态码与响应体，同一键配不同载荷返回 409 `IDEMPOTENCY_CONFLICT`；失败响应不缓存。MCP 凭据轮换后，已批准或等待中的调用在执行前发现凭据版本变化会返回 `TARGET_CHANGED` 且不发送业务请求，新请求需要重新核对与授权；管理页的敏感字段禁止字面凭据，配置响应只回显引用或脱敏状态。

`Snapshot.capabilityState` 按实例返回 `{instanceId, slotId, role, skills, mcp}`：技能给出来源、标识、模式、摘要与是否已加载，MCP 给出服务别名、连接标识、工具显示名、加载方式与是否已加载；不含正文、资源文本、参数 Schema、凭据或原始外部响应。历史运行镜像保留同一摘要，不复制固定技能正文、资源文本、MCP 工具描述/参数 Schema，并把 MCP 调用参数与原始结果替换为摘要字段；活动运行能力如何进入核对见运行等待。

管理页事件流 `GET /projects/:id/capability-events` 推送 `skills.changed`、`mcp.status`、`mcp.tools.changed` 和 `mcp.operation`，只携带资源标识、修订值、状态或操作标识；订阅后应重新获取全量快照，忽略已处理版本，断线后重新订阅。运行轨迹记录 `skill.loaded`、`skill.load.failed`、`skill.resource.read`、`mcp.tools.loaded`、`mcp.call.started`/`completed`/`failed`/`unknown` 的脱敏摘要，事件附带实例标识、调用标识和步骤；不含完整正文、参数或密钥。MCP 调用结果未知时运行进入外部效果核对等待，操作保持 `unknown` 且不会自动重试；明确的服务业务错误按已确认结果结算。

失败响应：参数、技能内容和选择错误返回 400（`INVALID_SKILL`、`INVALID_MCP_CONFIG`、`INVALID_SELECTION` 等）；来源、路径和授权拒绝返回 403（`SKILL_PATH_DENIED`、`MCP_FORBIDDEN`、`TOOL_REVOKED`）；缺失资源返回 404（`SKILL_NOT_FOUND`、`MCP_SERVER_NOT_FOUND`）；版本、摘要、引用、目标和能力变化返回 409（`VERSION_CONFLICT`、`SKILL_DIGEST_CHANGED`、`TARGET_CHANGED`、`MCP_CLEANUP_PENDING` 等）；MCP 暂不可用或等待凭据返回 503（`MCP_UNAVAILABLE`、`MCP_CREDENTIALS_MISSING`）。工具调用的领域结果通过操作结果或运行检查点返回，不能仅凭 HTTP 200/202 判定业务调用成功。

## 14. 桌面 Host 退出与通知意图

桌面 Host 通过私有 IPC 控制消息管理退出与通知，不经页面 HTTP 或 SSE 暴露。`inspectQuit` 与 `prepareStop` 的摘要包含 `activeRuns`（全部非终态根运行）、`pausedRuns`、`pendingApprovals`、`pendingInteractions`、`backgroundProcesses`、涉及的 `projects` 与逐运行 `runs`，以及摘要修订 `revision`；这些分类与运行总数重叠，不能相加。查询超时、失败或任一字段为 `null` 时主进程按无法确定处理，不能当作空闲；建议 2 秒查询超时。`prepareStop` 冻结新的外部写请求并排空已接收的有限请求，返回令牌与摘要；`resume` 撤销准备并恢复写入；`stop` 校验令牌后等待 Host 的一次 `Service.close` 并回报完成。重复调用保持幂等，未知状态与停止超时的处理见[后台任务与异常恢复决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-background-lifecycle.md)。

Host 在业务状态提交后发出通知意图，只有新审批进入待处理、根运行完成和根运行失败三类；审批以交互 ID、终态以事件序号标识，父子图只按根运行终态通知。历史恢复、回放与重连不补发，主进程按工程、运行、类型及交互 ID 或终态序号去重，再决定是否发送系统通知；页面不各自根据事件流弹通知。系统通知只使用固定文案与安全的工程名，不含命令正文、密钥、完整路径或模型输出；点击只打开对应运行或待办并展示当前快照，不执行审批。摘要与冻结字段见 [@weave/core](../../packages/core/README.md#退出摘要写入冻结与通知意图)，Host 控制契约与状态机见 [@weave/server](../../apps/server/README.md#停止摘要与通知)。
