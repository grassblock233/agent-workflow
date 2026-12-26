# 本地服务接口参考

本文说明浏览器调用约定、返回结构和错误语义。逐项路径由 [HTTP 接口表](../../packages/http/README.md#本机-api)维护，业务与运行语义由 [Core](../../packages/core/README.md)提供，调度和存储见[后端设计](backend-design.md)。

## 1. 身份与版本

浏览器同源访问 `/api/v1/session`。后续请求带会话 Cookie，非 GET 请求还需携带 `X-Weave-CSRF`。

桌面版由 Electron 主进程代理同一套接口：页面来源固定为 `weave-app://app/`，主进程只在私有内存保存 `weave_session`，页面 `GET /api/v1/session` 只取得 `csrf`，其余请求由代理补 Cookie 并按允许列表转发。桌面 Host 以 `auth: 'bridge'` 启动，还要求主进程经私有 IPC 下发的内部凭证头（`x-weave-desktop-token`）；该头不属于公开 API，普通 Web 实例忽略它，仍只接受会话 Cookie 与 CSRF。凭证错误返回 `403` 与 `BRIDGE_AUTH_REQUIRED`；代理不可达或会话建立失败时页面收到 `503` 与 `code: HOST_UNAVAILABLE`，不产生业务写入。代理路径、请求头与流式规则见[桌面应用](../../apps/desktop/README.md#通信与代理)。

旧版写命令、仓库初始化、首次提交和应用交付要求 `Idempotency-Key`，超时重发时保持原键和载荷。工程路由直接执行操作，不按此键重放回执。启动工程运行后若响应丢失，先刷新运行列表核对结果，重复提交可能创建多次运行。

编辑资源时校验 `expectedVersion`，它是资源当前内容的内部并发校验值，不是可选择的历史版本。创建工作流时的 `value` 包含名称、图与可选布局。全局启动传入 `workflowId` 和 `workspaceId`，工程启动由路径指定工作区。两者在活动运行去重前都拒绝 `inputs`；服务端从当前目录固定本次运行使用的资源。请求携带工作流、角色或模块版本参数时返回 `INVALID_VERSION`，不读取或生成历史定义。

| 操作 | `expectedVersion` 来源 |
| --- | --- |
| 编辑资源、授权、初始化仓库 | 对应资源的当前 `version` |
| 运行控制、调整 Shell 策略、应用交付 | 运行的 `version` |
| 草稿、正式回答、Shell 决定 | 待办的 `revision` |
| 核对外部效果 | 对应操作的 `version` |

## 2. 查询与等待

[公开类型](../../packages/contracts/README.md)中的 `Summary` 描述列表项，`Snapshot` 提供展开图、待办、允许动作和结果。普通问答的回答以问题标识为键，选择项用选项标识。草稿与正式提交分离。节点报告按调用 ID 与游标查询。

待办草稿和正式回答接口的 `:id` 使用运行快照返回的交互 ID，经 URL 路径段编码后传入。服务端解码后查找待办，支持 `question:<调用 ID>` 等带冒号的 ID。

`Snapshot.usage` 汇总本次运行的业务和总结请求。`input`、`output`、`cachedInput` 只累计已知值，`incomplete` 和 `cacheUnknown` 分别标记输入输出和缓存统计缺失。

`usage.context` 取最近一次有估算的请求，`value` 是估算输入，`window` 是有效窗口，`occupancy` 为两者的比值。`input` 在这个子对象中表示扣除输出预留和安全余量后的可用输入预算。

`stream.delta` 事件的 `payload.invocationId` 关联角色调用。模型片段在 `payload.payload` 中携带 `requestId`、`nodeInvocationId`、`instance`、`role`、`type` 和 `text`。`text`、`reasoning`、`reasoning-summary` 三种类型分别传递业务正文、模型思考和推理摘要，按请求和类型独立脱敏。`payload.payload.publicSpeaker` 仅随被点名且未配置工具的参与者业务正文发送，提供 `role`、`nodeInvocationId`、`discussion`、`topic` 和可选的 `round`。流式片段只供临时预览，正式发言以 `discussion.speech` 为准。按编排节点的执行槽查询轨迹时，分页前合入该槽调用的编排器记录，返回行的 `nodeInvocationId` 为该槽 ID。按编排器实例作用域查询仍返回该作用域的原始记录。本机轨迹仅按节点过滤且未指定调用或证据时，业务行可带 `detail.localThought`，其中 `reasoning` 是脱敏思考，`summary` 是供应商返回的推理摘要。重连时按[事件游标](../../packages/http/README.md#本机-api)补读并刷新快照。

打回确认使用 `review_confirmation`，唯一文本题的 `text` 传入序列化的 `ReviewReply`。外层 `expectedVersion` 对应待办版本，内层回传 `details.binding` 和唯一 `requestId`。草稿不触发动作。正式回答支持 `revise`、`recheck`、`accept_current` 和 `cancel`。修改时每个问题恰有一个决定，补充任务的正文不能为空。接受成果要求完整问题 ID 列表和理由。同版本同内容重试返回已消费的回执。快照 `boards[].reviews` 提供原报告、证据、决定和修订清单，字段见[运行契约](../../packages/contracts/src/runs.ts)。

修订合并后由 `revision_scope` 单选待办绑定 `base`、`sha`、`scope`、`files`、`extra` 和 `diff`。`details.findings[]` 包含 `path`、`reason`、`impact`，行级发现还包含 `side`（原版或新版）、从 1 开始的 `line` 和 `text`。`warning` 表示覆盖不完整。客户端使用待办实际返回的选项 ID 提交，旧记录可缺少新字段。

## 3. 失败与重试

参数错误返回 400，来源与授权错误返回 403，缺失资源返回 404，版本、幂等、工程占用或工程路径冲突返回 409，锁工具不可用返回 503。响应中的 `code` 标识原因，`currentVersion` 可用时指出服务端版本。工程锁竞争为 `PROJECT_BUSY`；目录权限不足、锁工具不可用、路径被替换与清单身份不符分别为 `PROJECT_LOCK_PERMISSION`（403）、`PROJECT_LOCK_UNAVAILABLE`（503）、`PROJECT_PATH_CHANGED`（409）与 `PROJECT_IDENTITY_MISMATCH`（409），失效或过期的页面句柄为 `PROJECT_LEASE_INVALID`、`PROJECT_LEASE_EXPIRED` 或 `PROJECT_LEASE_MISSING`。状态命令成功只表示已受理。运行的最终状态从最新快照读取。界面重连见[浏览器同步](../reference/browser-sync.md)。

桌面 Host 在退出准备与停止期间会冻结新的外部写请求：非安全方法返回 503 与 `code: HOST_STOPPING`，读取、只读校验与预览、已接收的有限请求和既有事件流继续收尾。页面收到该错误时应停止发起新写入；退出被取消后 Host 恢复接收写入。冻结范围与内部检查点写入见[桌面 Host 退出与通知意图](#14-桌面-host-退出与通知意图)。

## 4. 运行正文与文件

出口按声明的端口名在 `output` 返回正文。需要保存本地文件时，在工作流中显式连接[独立文件节点](modules.md#11-独立文件节点)。文件操作通过运行操作记录和写入回执核对。

## 5. 启动与报告

[文本图](modules.md#4-文本图边界)使用 `POST /projects/:id/runs` 提交 `workflowId`，传入 `inputs` 时返回 `INVALID_RUN_INPUTS`。启动拒绝 `handoff`（`INVALID_HANDOFF`）。未初始化、没有提交、目录不是仓库根分别返回 `GIT_NOT_INITIALIZED`、`GIT_INITIAL_COMMIT_REQUIRED`、`WORKSPACE_NOT_REPOSITORY_ROOT`。绑定变化（`RUN_BINDING_CHANGED`）时刷新定义后再启动。详见[启动与执行](runs.md#2-启动与执行)。报告可同时按节点调用和角色调用过滤，`after` 为过滤后的条目偏移量。

## 6. 模板校验与权限

图中的 `template` 引用角色当前定义，不支持指定历史版本。模块角色通过表单的 `resource` 标识，保存前校验其存在和模型能力，启动时再检查凭据及授权。重复导入运行结果、内部任务阶段或带未声明字段的内置模块会被拒绝。撤权与检查点不兼容分别报告。

## 7. 外部操作核对

依据运行快照中操作的 `canReconcile` 判断是否允许[终态和历史子图补证](../../packages/core/README.md#终态和历史子图补证)。仍在等待核对的活动调用使用交互回答入口。说明与实测结果分别保存，提交备注只触发复核。

活动 Agent 的 `reconciliation` 待办通过操作标识与版本绑定执行槽，回答还需匹配交互修订号。以当前问题的选项 ID 提交决定，补充说明可留空。结算时优先读取最新可信凭证。操作的 `decisions` 按版本记录选择、观察、脱敏备注及结果。结果为 `verified` 表示采用实测结果，`restricted` 表示现场条件已不允许原选择，`unknown` 表示实际影响未知。备注不构成证据。

| 操作 | 核对依据与可选决定 |
| --- | --- |
| 前台 Shell | 匹配同一 `process_id` 且已确认的退出记录。完全没有记录时，用户确认进程未启动或已结束后可跳过或让 Agent 重试。已有未确认记录时只能重新核对或终止 |
| 后台 Shell、停止进程 | 重新核对或终止。停止操作核对原所有者和后台进程的退出凭证，保留真实退出原因。可能存活时拦截相同目录的同一命令 |
| 文件 | 对照源、目标和摘要重新核对，无法确认时保留路径锁。移动后两份文件仍在时提示已复制，可核实现场后重查或终止 |
| MCP | 无远端查询凭证时可重查本机记录、跳过或终止。跳过保留 `unknown` 与原有归档、删除限制，同次运行内拒绝向相同目标或连接的同一工具再次提交 |

跳过与让 Agent 重试分别返回工具错误 `OPERATION_SKIPPED` 和 `AGENT_RETRY_REQUESTED`。前台命令记为 `partial`，不生成退出码。相同目录和命令的跳过项由宿主拦截。重试只返回指导，同次调用的下一条前台命令通过 `retryOf` 和 `attempt` 关联，仍须经过正常授权。独立节点和已有待办沿用原选项，旧版「按工具失败继续」仍返回 `SHELL_RESULT_UNKNOWN`。

## 8. 运行中断、系统暂停与终止

本机 `GET /api/v1/runs/:id/recovery` 只读返回运行版本、状态、人工保持、执行目录、已提交节点、未核对操作、尝试和失败记录。逐项检查 `failures[].actions` 和 `blockers`。多项未处理失败返回 `MULTIPLE_FAILURES`，外部操作不明返回 `RECONCILIATION_REQUIRED`，实例不符合条件返回 `NODE_NOT_RETRYABLE`。历史记录不提供重试动作。

仅对预览允许的实例发送 `POST /api/v1/runs/:id/retry`，使用独立的 `Idempotency-Key`，正文仅含 `expectedVersion`、`failureId`、`mode`（固定为 `retry-node`）。回执包含 `runId`、`version`、`attemptId`、`status`。同键同载荷返回原回执，版本冲突后重新预览并由用户确认。存在人工保持时回执状态仍为 `paused`。适用范围见[失败节点保留与重试](runs.md#24-失败节点保留与重试)。

`model_interrupted` 待办返回原因代码、角色和请求额度，若存在对应请求还会提供请求标识及已上报用量。第一题选择“重新请求”或“结束调用”。第二题可通过 `text` 指定从 1 到 `details.maxOutput` 的十进制整数。重新请求使用最近完整步骤，新额度只在这次调用内生效。中断前的片段不作为下一次工具输入。

必需技能被停用或授权撤销时，运行服务把受影响根运行置为系统暂停，原因写入快照的 `reason`，该运行不再调度新节点。条件恢复后服务按[恢复条件](runs.md#23-谁负责恢复)重新核验并自动恢复原根运行，人工保持期间除外。等待中的其他交互保留，终止请求优先于迟到的恢复通知。终态运行不接受运行控制或恢复请求。

对本机活动根运行发送 `POST /api/v1/runs/:id/pause`、`POST /api/v1/runs/:id/resume` 或 `POST /api/v1/runs/:id/cancel`，携带 `Idempotency-Key` 和 `expectedVersion`。暂停期间快照以 `manualHold` 表示人工保持，`pauseCodes` 汇总原因码。`actions` 指示可请求的操作，继续需要稳定暂停并重新检查阻塞条件。工程运行在服务恢复并取得运行租约前拒绝手动暂停和继续，返回 `PROJECT_RECOVERY_PENDING`。响应是受理结果，最终状态从最新快照读取。`POST /projects/:id/runs` 发现同工程与工作流已有未结束根运行时返回该运行，不创建第二个。

`POST /api/v1/runs/:id/messages` 发送团队消息，body 为 `{expectedVersion, teamId, to, body, wake?, task?, replyTo?}`。`teamId` 必须是当前代次团队，`to` 是未释放成员 ID 或编排器实例 ID，`wake` 缺省为真。响应包含消息 ID、顺序号、接收状态与是否解除等待；`accepted` 只表示收件箱接受，领取仍由成员调用完成。计划尚未批准、团队已交接或关闭、目标属于旧代或已释放成员时拒绝；终态运行返回 `RUN_TERMINAL`，版本过期返回 `VERSION_CONFLICT`。同一 `Idempotency-Key` 重试不重复记录，消息查看不改变 `delivered`。

工程镜像与终态历史记录只读：`GET /projects/:id/runs/:runId` 返回 `live: false` 或终态时，`actions` 不提供运行控制、运行删除、保存为模块或资源写入；对终态运行请求保存为模块返回 `RUN_TERMINAL`，对工程镜像请求删除返回 `RUN_READ_ONLY`。本机运行归档后 `archive.state` 为 `done`；公开镜像写入失败时保留归档所需材料并返回 `archive.state: 'pending'` 与原因，由恢复流程重试。

## 9. Shell 授权

`shell_approval` 携带实际预检命令、目录、解释器、执行方式和超时。通过 `POST /api/v1/interactions/:id/answer` 发送 `decision`，取值为 `approve`、`reject` 或 `approve_run`。依次表示仅允许本次、拒绝、允许本次及本运行后续命令。该类型不接受草稿，不能仅提交普通 `answers`。已排队的其他命令仍需单独处理，关闭弹窗不产生决定。团队成员挂起等待 Shell 审批时，运行快照即列出该待办，其他成员仍在执行时也可回答。

`PUT /api/v1/runs/:id/shell-policy` 使用运行版本修改 `mode`，可取 `ask`、`allow` 或 `workspace`。分别表示逐次询问、运行免审批和跟随工作区。`shell.override` 是本次运行的设置，`shell.effective` 是实际策略。工作区 `deny` 优先。设置覆盖该根运行及其子图，重启保留，重新运行另起作用域。

`PUT /api/v1/workspaces/:id/grants` 发布完整 `grants`，省略项取默认值。修改 `shell` 时需保留其他工具策略。收到 `workspace.policy` 时刷新工作区和运行快照。

## 10. 仓库和受审文件

运行快照的 `deliveries` 列出受审记录。概览、文件清单、单文件、差异、预览和下载均接受 `deliveryId` 查询参数，可与 `path` 一起使用。只有一项时可以省略，多项未指定返回 `DELIVERY_ID_REQUIRED`。指定其他运行的记录或无资格的记录返回 `DELIVERY_NOT_FOUND`。

`GET /api/v1/workspaces/:id/git` 返回仓库根目录、分支、HEAD、变更与暂存文件。`missing` 表示无仓库，`unborn` 表示无首次提交，`ready` 表示已有基线。位于仓库子目录时返回 `WORKSPACE_NOT_REPOSITORY_ROOT`。

仅当响应含 `action` 且用户确认时，向同一路径发送 POST 请求。正文使用 `expectedVersion`、`kind` 和 `confirmation`，后两项分别取自 `action.kind` 和 `action.confirmation`。

`init` 只创建仓库。`initial-commit` 基于当前暂存区创建首次提交，允许空树，不会自动暂存文件。确认绑定实际目录身份，首次提交还绑定仓库公共目录身份、分支和暂存区。现场改变导致 `GIT_STATE_CHANGED` 时，重新查询并再次确认。

[交付查询](../../packages/core/README.md#受审交付)读取已通过审查的提交。单文件路径使用仓库内相对路径，拒绝空段、`.`、`..` 和 NUL。读取和单文件下载限 8 MiB 以内的普通文件，符号链接和子模块仅列出条目。含 NUL 或无法按 UTF-8 解码时 `text` 为 `null`。

只有本机运行记录中的受审交付可用于仓库查询和应用。工程目录中的运行镜像用于只读回放。伪造出口字段、修改镜像或另存工作流都不能产生受审资格。

预览仅接受可解码的 `.htm` 和 `.html` 文件。响应设置沙箱和内容安全策略，仅放行内联样式、数据图片与数据字体。工作台通过 `sandbox=""` 的 iframe 嵌入预览，脚本与表单提交被禁用。

## 11. 应用到当前分支

应用请求体中的 `deliveryId` 与查询时选择的记录一致。应用前核对交付概览的 `currentBranch`、`currentHead` 与 `sha`。只有明确确认后才向 `POST /api/v1/runs/:id/delivery/apply` 发送 `confirmed: true`、`expectedVersion`、`expectedBranch`、`expectedHead` 和 `reviewedSha`。分支使用完整引用，提交使用完整 SHA。成功响应包含 `branch`、`before`、`sha` 和 `merged`。收到 `delivery.changed` 后重新获取概览。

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

工程路由以 `/api/v1/projects` 开头，由 [@weave/http](../../packages/http/README.md#工程与仓库路由)挂载；[Projects](../../packages/projects/README.md) 管理工程生命周期与资源，[Core](../../packages/core/README.md#工程目录与工程-api) 负责启动运行和查询历史，路径和请求形状以[HTTP 接口表](../../packages/http/README.md#工程与仓库路由)为准。工程目录、本机状态和迁移行为见[工程与欢迎页](../guides/projects.md)。

工程根目录由跨进程锁保护。目录迁移或重新打开到新路径时，本机工具授权恢复默认，`mcpBindings`、`mcpGrants` 与 `readOnlyMcpExceptions` 清空，已有 `disabledSkills` 保守保留；角色文件只保存逻辑绑定。`POST /projects`、`POST /projects/open` 的 body 可带页面会话标识 `session`，成功后 `ProjectInfo.leaseId` 返回该编辑会话句柄；`POST /projects/:id/lease` 为刷新或深链接重新登记（body `{owner}`），`POST /projects/:id/lease/renew` 按 `{leaseId}` 续约，`POST /projects/:id/close` 携带 `{leaseId}` 只释放该句柄。没有提供句柄的旧关闭请求不释放其他持有者；没有提供 `session` 的旧打开与写入只使用本次操作期间的临时锁。另一窗口或进程持有工程锁时，打开、写入、运行启动、目录迁移和恢复返回 409 `PROJECT_BUSY`。

`GET /projects/recovery` 返回本机待处理恢复列表，条目包含 `projectId`、可选 `name`/`path`、原因码 `code` 与 `message`；`POST /projects/recovery/retry` 可按 `{projectId}` 或全部重试，返回最新列表。被占用、路径失效或清单不匹配的工程在待处理期间不调度运行、不写运行镜像、不改写任务状态；解除后重试重新校验工程身份、资源版本与待核对操作，成功后同一运行只恢复一次。运行引用覆盖终态、检查点与镜像写入，等待审批、暂停或未核对外部操作时保留；关闭页面只释放编辑引用。

桌面端“在文件管理器中显示”使用只读查询 `GET /projects/:id/reveal`：`kind=project` 返回工程真实目录；`kind=run` 配合 `runId` 只返回工程 `.weave/runs/` 内存在的运行镜像；`kind=delivery` 配合 `artifactId` 只返回属于该工程且状态为 `written`、`kept`、`copy` 或 `conflict` 的本机文件。越界、缺失或虚拟交付项分别返回 `REVEAL_NOT_LOCAL`、`REVEAL_PATH_NOT_FOUND` 或 `ARTIFACT_NOT_FOUND`，`kind` 与标识非法返回 `INVALID_ARGUMENT`；该路由只供桌面主进程调用，主进程仍会再次核对清单身份、真实路径与文件存在后再交给系统文件管理器，Git 受审文件继续通过下载取得。

模块目录为讨论节点提供分类、种类和可展开标记，内置组合另附可复制的图定义。复制后按实例中的图执行。

资源库接口 `GET /projects/:id/library/agents` 和 `/modules` 合并工程、用户全局与内置资源，返回作用域、名称、当前内部修订值 `version` 与引用位置；不提供历史版本列表、可用版本或按号读取。`import` 把内置/全局角色当前定义复制到工程，`publish` 把工程角色发布为全局当前定义；`id`、名称与并发冲突分别返回 `AGENT_EXISTS`、`NAME_CONFLICT`、`GLOBAL_EXISTS`、`VERSION_CONFLICT` 或 `BUILTIN_READ_ONLY`。向已存在的全局目标发布时必须带目标当前 `expectedVersion` 或提供新的 `globalId`，确认后目标变化时重新核对。删除被引用工程角色返回 `AGENT_REFERENCED`，带 `replacementId` 时重写受影响工作流后再删除；多份工作流替换在失败时回滚，不留下半替换结果。`ProjectInfo.missing` 每次读取重新计算角色、模型、凭据、模块和模型工具能力问题；依赖缺失允许保存为草稿，启动运行前严格校验。

`GET /projects/:id/library/agents` 的条目通过 `value` 返回角色定义。工程与全局角色保存拒绝 `inputs`、`outputs` 和 `graphEdit`。`agentManage` 表示可担任编排器。端口和反馈轮次的对话设置保存在节点上。

成员管理和图编辑的工具列表、作用域及错误码见 [Core 成员管理](../../packages/core/README.md#成员管理动态执行与图编辑)。图编辑的设计取舍见[运行时图编辑决策](../../.agents/notes/implemented/feature/2026-12-17-runtime-graph-editing.md)。

`GET /api/v1/tool-library` 返回 `{basePrompt, groups, tools}`。条目包含来源限定 ID、名称、分组、描述、参数 Schema、启用条件、生成指导和适用的动态示例。

`POST /api/v1/projects/:id/prompt-preview` 接收 `{definition, graph?, nodeId?}`。预览节点时提交节点所在层的图及 ID，服务端校验记忆授权边并按节点覆盖解析模型和工具。响应包含 `{sections, system, environment, tools, warnings}`，基于静态可判定的工具集合，使用现有会话校验与响应脱敏。对当前工程策略禁止或需要确认的工具附加提示。定义包含 `skills` 或 `mcp` 时，响应还返回 `skillCatalog`、`mcpCatalog`、`initialTools`、`catalogRevision` 与 `estimatedInput`；缺失、禁用和未授权的能力写入 `warnings`，`initialTools` 列出首轮会绑定的内置工具和角色能力工具，`estimatedInput` 为系统消息、工具定义和环境材料的近似输入 Token 数。

工程模块接口位于 `/projects/:id/modules`：`GET/POST` 列表与创建，`GET/PUT/DELETE /:moduleId` 读取、保存替换与删除；POST body `{value, id?, note?}`，PUT body `{value, expectedVersion, note?}`。新模块必须包含有效入口/出口图，公开端口由 `endpoints` 推导；`value` 只接受 `name`、`description`、`graph`、`layout`。`LibraryModule` 提供 `version`、`inputs/outputs` 和 `editable`；`ProjectInfo.modules` 只列当前定义，不提供模块历史。`GET /projects/:id/modules/:moduleId` 与 `/agents/:agentId` 携带 `?version=` 时返回 `INVALID_VERSION`。

`GET /projects/:id/workflows/:workflowId` 始终读取当前内容；携带 `?version=` 时返回 `INVALID_VERSION`。PUT 使用 `expectedVersion` 校验并发修改，成功后覆盖工作流并递增内部修订号，冲突返回 409。工程工作流响应包含[创建时间 `createdAt`](resources.md#1-身份与存储)。

模块只从编辑态的静态定义创建。运行帧和历史快照均不能另存为模块。

运行快照的 `boards` 按帧和编排节点提供计划版本（含计划调用 ID）、团队代次（含协调调用 ID、就绪提示、认领、成员、任务、分派与消息）和工作树。计划交互通过待办回答，批准仅对预览版本有效。见[任务板](modules.md#12-编排任务板)。

运行摘要的 `version` 表示快照版本。运行历史按工作流名称展示。

运行轨迹接口 `GET /projects/:id/runs/:runId/trace` 支持 `after`、`limit`、`node`（节点槽 ID）、`invocation` 与 `evidence` 查询，返回 `{entries, more, next}`；单页最多 500 条，客户端以 `next` 作为下一页 `after` 增量读取全部记录。实时运行沿用 `/runs/:id/events` 事件流并按 `lastEventSeq` 补读；只存在于 `.weave/runs` 的历史运行没有事件流，只能读取快照与轨迹。

运行快照的 `memoryPools` 数组按 `frameId` 与 `nodeId` 标识池，包含配置、`count`、`chars` 和脱敏后的 `entries`。该信息适用于运行与历史画布，包含未写入的空池。写入回执键属于运行检查点。

`POST /projects/:id/validate` 支持 body `{graph, mode?, workflowId?}`。指定 `workflowId` 时，本次提交的图覆盖目录中同一工作流参与引用解析。递归报告 `RECURSIVE_CALL`，缺少目标报告 `MISSING_GRAPH`，两者均包含调用路径。草稿允许缺线。校验还返回 `{valid, issues, warnings}` 列出各层 Agent 节点的技能与 MCP 绑定问题；校验只读已缓存目录，不启动服务或建立远端连接，未缓存或过期目录作为问题或警告。`POST /projects/:id/runs` 在创建运行前对必需能力做同样预检，必需能力缺失、禁用、未授权或目标不匹配时返回 400 且不创建运行；显式 `skillSelections` 参与检查。

`POST /api/v1/providers` 可按 [ProviderConfiguration](../../packages/contracts/src/resources.ts) 一次提交提供商与模型变更。`models` 只包含新增、修改或删除项，删除使用 `value: null`。任一版本冲突或校验失败均回滚。省略 `key` 保留当前连接密钥，空字符串清除密钥。成功返回提供商 `id`。新建时若 ID 已被现有提供商占用，返回 HTTP 409 和 `PROVIDER_ID_EXISTS`。更新时版本过期仍返回 HTTP 409 和 `VERSION_CONFLICT`。

`DELETE /api/v1/providers/:id` 要求 `expectedVersion`，在同一事务中删除提供商及其全部模型，提交后清除该提供商各连接的本机密钥。自定义提供商可用同一 ID 重新创建，版本继续递增。旧配置的 ID 若被密钥脱敏，提供商与模型列表用同一临时标识（以 `~` 开头）关联，仅供删除，服务重启后需重新获取。

`POST /api/v1/providers/discover` 接收 `baseURL`、`protocol` 和可选的 `id`、`key`，向根地址下的 `/models` 请求模型列表并返回去重后的 `ids`。仅当提供商、地址和协议匹配时可复用已保存的密钥。请求不跟随重定向，超时 10 秒，响应上限 2 MB。

`POST /api/v1/providers/:id/test` 对指定模型发送一次最小请求。缺少凭据返回 HTTP 200 的 `{ok:false, code:'MISSING_CREDENTIAL', requestSent:false}`；失败码包括 `AUTH_FAILED`、`MODEL_OR_ADDRESS_NOT_FOUND`、`ADDRESS_UNREACHABLE`、`CAPABILITY_MISMATCH` 和 `PROVIDER_ERROR`。响应只包含固定中文说明，不含上游错误正文或凭据。

工程终端与 Git 只读清单的路由、请求字段与宿主职责见[工程接入与接口边界](../development/integration.md#3-终端会话接口)与[工程接入与接口边界](../development/integration.md#4-git-文件清单)。终端事件流不属于运行事件流，游标与重连规则独立；Git 清单不初始化仓库、不提交、不返回文件正文。

## 13. 能力库、技能与 MCP

能力库接口沿用[身份与版本](#1-身份与版本)、会话、CSRF、`no-store`、4 MiB JSON 请求限制和响应脱敏。Skill 配置使用 `version`/`expectedVersion`，技能正文使用 `digest`/`expectedDigest`，目录使用 `revision`。`skillKey` 是服务端对 `source` 与 `id` 的不透明 URL 安全编码，仅用于寻址；服务端仍校验工程归属、来源和写入能力。

Skill 路由位于 `/projects/:id/library/skills`：`GET` 返回 `{revision, complete, items, diagnostics}`，可按 `source` 与 `query` 过滤；`POST /scan` 强制重新扫描；`GET /:skillKey` 返回元数据、正文（不含 frontmatter）、文件清单、摘要和 `writable`；`GET /:skillKey/file?path=` 读取受限文本（`SKILL.md` 返回正文）；`POST` 新建与 `PUT /:skillKey` 编辑都接收含 frontmatter 的完整 `SKILL.md` 内容并按摘要校验；`POST /import-preview` 与 `/import` 完成导入预览和确认；`GET /:skillKey/references` 按作用域与角色 ID 返回当前角色、按位置返回工作流与模块节点，以及受影响的活动运行引用；`DELETE /:skillKey` 需提供 `expectedDigest`，存在角色、工作流节点或活动运行引用时返回 409 `RESOURCE_REFERENCED` 并保留技能。`GET /skill-roots` 返回本机自定义根和版本，`PUT /skill-roots` 用 `expectedVersion` 保存 `alias`、`path` 数组。目录不完整时保留可验证条目并返回诊断；来源缺失、同名冲突、路径越界、内容变化和版本冲突分别以 `SKILL_*` 错误码报告。

MCP 路由位于 `/mcp/servers`：`GET` 返回配置摘要、状态、目录缓存时间、指纹和修订值，不自动建立连接；`POST` 保存配置并默认停用；`GET/PUT/DELETE /:connectionId` 读取、按版本更新和删除配置。`POST /probe` 接收 `draft` 或 `connectionId`，要求 `confirmed: true`，返回 202 和操作标识；`POST /:connectionId/enable` 同样要求确认，`disable`、`restart`、`refresh` 接受 `expectedVersion` 并返回 202。`GET /mcp/operations/:operationId` 返回 `{operationId, status, result?, error?}`，直至 `completed` 或 `failed`；探测结果包含 `connected`、`listed`、`tools`、`truncated` 和关闭结果。`GET /:connectionId/tools` 只返回最近缓存目录、完整性与过期标志，不隐式重连；`/:connectionId/references` 列出引用该连接的工程与绑定别名；`/:connectionId/diagnostics` 按 `after`/`limit` 截取当前状态中的脱敏诊断，不保存历史诊断流。凭据接口 `GET /mcp/credentials` 只返回引用名、已配置状态和版本，`PUT /mcp/credentials/:ref` 写入密钥，`DELETE` 删除引用；密钥不回显到响应、事件或日志。

工程工作区的扩展字段为 `disabledSkills`、`mcpBindings`、`mcpGrants` 和 `readOnlyMcpExceptions`。服务端按资源标识和当前配置约束校验这些字段，保存旧客户端省略的字段时保留原值，显式空集合表示撤销。角色 `AgentDefinition` 的 `skills` 与 `mcp` 数组保存来源键、调用模式、工具选择和必需性；旧角色缺省等价于空数组，不会自动获得新权限。`POST /projects/:id/runs` 可额外传 `skillSelections: [{nodeId, source, id}]`，按斜杠分隔的调用路径定位且不并入 `inputs`；选择结果绑定本次运行，必需的手动技能未选择、目标路径没有对应 Agent 节点或绑定不存在时启动校验失败。

能力库能力路由的写动作（含 `PUT /skill-roots`）接受 `Idempotency-Key`：同一会话、路由与键在成功响应后重放返回原状态码与响应体，同一键配不同载荷返回 409 `IDEMPOTENCY_CONFLICT`；失败响应不缓存。MCP 凭据轮换后，已批准或等待中的调用在执行前发现凭据版本变化会返回 `TARGET_CHANGED` 且不发送业务请求，新请求需要重新核对与授权；管理页的敏感字段禁止字面凭据，配置响应只回显引用或脱敏状态。

`Snapshot.capabilityState` 按实例返回 `{instanceId, slotId, role, skills, mcp}`：技能给出来源、标识、模式、摘要与是否已加载，MCP 给出服务别名、连接标识、工具显示名、加载方式与是否已加载；不含正文、资源文本、参数 Schema、凭据或原始外部响应。历史运行镜像保留同一摘要，不复制固定技能正文、资源文本、MCP 工具描述/参数 Schema，并把 MCP 调用参数与原始结果替换为摘要字段；活动运行能力如何进入核对见运行等待。

管理页事件流 `GET /projects/:id/capability-events` 推送 `skills.changed`、`mcp.status`、`mcp.tools.changed` 和 `mcp.operation`，只携带资源标识、修订值、状态或操作标识；订阅后应重新获取全量快照，忽略已处理版本，断线后重新订阅。运行轨迹记录 `skill.loaded`、`skill.load.failed`、`skill.resource.read`、`mcp.tools.loaded`、`mcp.call.started`/`completed`/`failed`/`unknown` 的脱敏摘要，事件附带实例标识、调用标识和步骤；不含完整正文、参数或密钥。MCP 调用结果未知时运行进入外部效果核对等待，操作保持 `unknown` 且不会自动重试；明确的服务业务错误按已确认结果结算。

失败响应：参数、技能内容和选择错误返回 400（`INVALID_SKILL`、`INVALID_MCP_CONFIG`、`INVALID_SELECTION` 等）；来源、路径和授权拒绝返回 403（`SKILL_PATH_DENIED`、`MCP_FORBIDDEN`、`TOOL_REVOKED`）；缺失资源返回 404（`SKILL_NOT_FOUND`、`MCP_SERVER_NOT_FOUND`）；版本、摘要、引用、目标和能力变化返回 409（`VERSION_CONFLICT`、`SKILL_DIGEST_CHANGED`、`TARGET_CHANGED`、`MCP_CLEANUP_PENDING` 等）；MCP 暂不可用或等待凭据返回 503（`MCP_UNAVAILABLE`、`MCP_CREDENTIALS_MISSING`）。工具调用的领域结果通过操作结果或运行检查点返回，不能仅凭 HTTP 200/202 判定业务调用成功。

## 14. 桌面 Host 退出与通知意图

桌面 Host 通过私有 IPC 控制消息管理退出与通知，不经页面 HTTP 或 SSE 暴露。`inspectQuit` 与 `prepareStop` 的摘要包含 `activeRuns`（全部非终态根运行）、`pausedRuns`、`pendingApprovals`、`pendingInteractions`、`backgroundProcesses`、涉及的 `projects` 与逐运行 `runs`，以及摘要修订 `revision`；这些分类与运行总数重叠，不能相加。查询超时、失败或任一字段为 `null` 时主进程按无法确定处理，不能当作空闲；建议 2 秒查询超时。`prepareStop` 冻结新的外部写请求并排空已接收的有限请求，返回令牌与摘要；`resume` 撤销准备并恢复写入；`stop` 校验令牌后等待 Host 的一次 `Service.close` 并回报完成。重复调用保持幂等，未知状态与停止超时的处理见[后台任务与异常恢复决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-background-lifecycle.md)。

Host 在业务状态提交后发出通知意图，只有新审批进入待处理、根运行完成和根运行失败三类；审批以交互 ID、终态以事件序号标识，父子图只按根运行终态通知。历史恢复、回放与重连不补发，主进程按工程、运行、类型及交互 ID 或终态序号去重，再决定是否发送系统通知；页面不各自根据事件流弹通知。系统通知只使用固定文案与安全的工程名，不含命令正文、密钥、完整路径或模型输出；点击只打开对应运行或待办并展示当前快照，不执行审批。摘要与冻结字段见 [@weave/core](../../packages/core/README.md#退出摘要写入冻结与通知意图)，Host 控制契约与状态机见 [@weave/server](../../apps/server/README.md#停止摘要与通知)。
