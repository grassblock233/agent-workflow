# 工程接入与接口边界

本文面向实现和评审人员，按仓库源码定位工程接入、接口归属与宿主职责。路径均相对 `agent-workflow` 根目录，HTTP 表省略 `/api/v1` 前缀。业务规则以[文档总览](../README.md)列出的主题文档为准，验证范围见[验收场景](acceptance.md)。

## 1. 源码归属

| 区域 | 源码定位 | 职责 |
| --- | --- | --- |
| 工程壳与工作流 | `packages/client/src/projects/ProjectShell.tsx`、`workflow/Editor.tsx`、`workflow/Canvas.tsx` | 每个工作流维护独立运行关联，统一画布承载编辑、执行和只读快照 |
| 节点与层级 | `workflow/PortCard.tsx`、`workflow/moduleNav.ts`、`projects/SideCard.tsx`、`run/ProcessView.tsx`、`shared/frames` | 复用选择、双击、路径、帧切换与过程归组，隔离状态和编辑命令 |
| 过程记录 | `run/useRunSnapshot.ts`、`run/useRunTrace.ts`、`conversation/discussionRows.ts` | 将事件与轨迹投影为同一套单人和多人阅读模型 |
| 交互 | `approval/Todo.tsx`、`approval/ShellApproval.tsx`、`projects/BottomPanel.tsx` | 复用题型、草稿及审批校验，拆出分页问题卡和工程待办 |
| 工程与全局资源 | `packages/projects/src`、`packages/dao/src` | 单份当前定义存储、工程锁、运行镜像与全局资源 |
| 执行 | `packages/core/src/runs`、`packages/workflow/src`、`packages/runtime/src` | 启动固定资源、帧调度、持久化和恢复各守原有职责 |
| 业务模块 | `packages/workflow-modules/src` | 设计与编排使用实际执行阶段，讨论类保持公开发言 |
| 接口 | `packages/contracts/src`、`packages/http/src`、`packages/core/src/legacy-commands.ts` | 同步公开类型、工程接口与通用命令 |
| 终端宿主 | `packages/terminal`、本机服务、HTTP、桌面代理、客户端 | 独立管理 PTY，网页不直接访问本机进程或桌面内部凭证 |

客户端通过类型导入引用 Contracts，公共包只通过声明的导出相互依赖。UI 无权直接写工程文件、数据库或执行系统命令。

### 1.1 工作台状态

工作台分别维护工程会话、工作流标签和画布查看上下文。工程保管终端及待处理汇总，工作流保管草稿、当前根运行和最近确认结果，查看上下文保管模式、所选帧、节点、阅读位置和筛选。进入快照时另建只读查看上下文，不替换活动执行的订阅。

运行订阅归到运行身份，画布、侧卡、底部面板和交付分别消费同一数据。运行深链接若解析到本机在途运行则定位对应标签，已结束记录及仅有工程镜像的记录打开只读快照，找不到记录则返回带提示的历史列表。

### 1.2 运行内容的来源

`PublicFrame` 中的 `graph`、`slots` 和 `history` 描述执行图。`PublicSlot` 的 `child` 和 `past` 描述当前及替换过的内部帧。`Trace.nodeInvocationId` 与 `PublicSpeaker` 提供关联依据。不能默认所有调用标识都等于节点 ID，过程聚合需要核对所属槽、实例与轮次。

服务端投影必须能确定每条公开记录的先后次序、说话者、调用归属与工具开始结束关系。缺少关联时由生成记录的一侧补足，不用客户端文本匹配猜测。工具结果缺少公开权限时返回摘要，不把底层原始参数发送给浏览器后再隐藏。

## 2. 接口语义

### 2.1 资源与运行

| 入口 | 语义 |
| --- | --- |
| `GET /project-templates`、`POST /projects` | 展示创建模板、初始化独立资源，模板来源仅用于识别 |
| `/projects/:id/workflows`、`/projects/:id/modules` 和工程角色资源 | 返回单份当前定义，写入时执行并发保护；读取历史版本或指定旧实现的请求被拒绝 |
| `/projects/:id/library/agents`、`/projects/:id/library/modules` | 保留列表、当前引用位置和合法管理动作，不提供版本列表或按号读取 |
| `POST /projects/:id/validate` | 检查当前资源、公开端口、调用环、权限与缺失依赖 |
| `GET /projects/:id/runs`、`POST /projects/:id/runs` | 列表与全新启动；已有同工作流未结束根运行时返回该运行，不接受工作流版本参数 |
| `GET /projects/:id/runs/:runId` 及 `/trace` | 读取公开快照及分页记录，历史查询不触发执行 |
| `GET /runs/:id/events` | 对在途运行推送实时更新，支持按序号补读 |
| `POST /runs/:id/cancel` | 核验目标与并发条件后终止所属根运行 |
| `PUT /interactions/:id/draft`、`POST /interactions/:id/answer` | 业务草稿与正式回答分离，审批类型单独验证 |
| `GET /projects/:id/library/skills/:skillKey/references` | 查询当前角色、节点与活动运行的实际引用，详情和删除预览共用 |
| `/mcp/servers`、`/mcp/servers/:connectionId` | 保留当前服务配置、探测、连接状态及写入保护 |
| `GET /workspaces/:id/git` | 基线检查的仓库根目录要求，返回分支、HEAD、变更与暂存文件 |
| `GET /workspaces/:id/git/changes` | 右侧页签的只读文件清单，按工程目录裁剪 |
| `/projects/:id/terminals` 集合与子路径 | 工程终端会话的列出、创建、事件、输入、尺寸与关闭 |

工程运行启动的最小请求如下。`title` 和显式 `skillSelections` 是可选项。

~~~json
{
  "workflowId": "requirement-analysis",
  "inputs": { "brief": "为项目增加任务清单" }
}
~~~

轨迹读取接受 `after`、`limit`、`node`、`invocation` 和 `evidence`。`node` 指节点槽 ID。按返回的 `more` 与 `next` 翻页，单页上限 500。轨迹分页游标与事件序号独立维护。草稿接口沿用交互自身的 `revision` 作为 `expectedVersion`，不从资源定义取值。

### 2.2 不提供的入口

以下能力不注册路由、不提供命令，也不在客户端保留入口：

- 模板升级预览与应用、模板旧快照比较与升级专用类型。
- 运行局部重跑、单节点试跑、预览与通用失败重跑；`rerunOf` 及对应来源标签。
- 资源版本列表、历史正文、按号读取、固定角色或模块版本、旧实现选择与覆盖输入。
- 技能引用中的角色版本列表与节点版本字段。
- 从已结束运行或只读镜像另存为工程模块。

直接请求上述入口不会创建运行、返回历史资源正文或改写模板。会改变引用语义的旧参数（工作流版本、角色版本、模块实现版本等）被明确拒绝，不转成当前对象。

### 2.3 写入保护

资源库删除的是历史选择和多份正文。更新当前内容的校验值 `version` 是不可选的内部并发字段，用于保存、删除、发布与迁移。交互修订、运行并发、外部操作校验、连接代次与格式识别使用各自独立的校验值。不得把同名字段合并成一个跨语义的版本号。

### 2.4 能力库的接口衔接

`packages/core/src/service.ts` 的 `skillReferences` 按当前角色收集引用：`roles` 携带作用域、`agentId` 与名称；`nodes` 保留工作流、嵌套位置、节点及可选角色身份；`activeRuns` 只统计受当前工程及该技能影响的未结束运行。角色与节点统计口径见[单份资源与引用 §2.4](../backend/resources.md#24-能力库的引用与提示)。

`packages/http/src/capability-http.ts` 和客户端 `library/SkillLibrary.tsx` 同步技能引用响应、类型、计数、删除确认和导航。`library/McpLibrary.tsx` 不展示配置版本或冲突中的版本措辞。`expectedDigest`、配置写入校验值、服务目标指纹和凭据核验仍用于防止覆盖与误授权。

### 2.5 暂停恢复与只读判定

| 实现 | 约束 |
| --- | --- |
| `Service` 在必需技能失效时暂停受影响运行，并在服务重启、授权及配置变化后按[恢复条件](../backend/runs.md#23-谁负责恢复)核对 | 系统暂停由内部恢复命令推进；等待交互使用原调用唤醒机制。人工工作台不提供手动暂停与继续 |
| `Projects.runsAt` 与 `projectRunView` 区分来源与终态 | `live` 只描述来源；终态运行及工程镜像不提供运行控制、回答或资源写入 |
| `POST /projects/:id/runs/:runId/save-module` | 仅本机未结束运行可读取执行图创建模块，终态请求在写入前拒绝 |
| 本机运行归档 | 先持久化公开快照与轨迹，再释放私有实例上下文、技能副本和恢复材料；归档失败保留材料并重试 |

当一个工作流正在执行而用户查看该工作流的旧快照时，后台继续维护活动订阅。快照页只消费指定历史运行的记录。回到活动标签才显示当前提问和终止入口。执行控制、业务回答和资源写入在服务端独立验证，不信任调用者传来的 `live` 或页面模式。

## 3. 终端会话接口

终端沿用本机同源请求和事件流，工程路径前缀为 `/projects/:id/terminals`。

| 请求 | 关键输入 | 响应或结果 |
| --- | --- | --- |
| `GET` 集合 | 当前会话与工程 | 可见终端摘要、会话标识、标题和状态 |
| `POST` 集合 | 初始列数、行数 | 新会话标识，宿主从工程解析起始目录与解释器 |
| `GET /:terminalId/events` | 会话和已读序号 | 输出片段、退出结果、连接错误或缓冲缺口 |
| `POST /:terminalId/input` | 用户主动输入的字符序列 | 有序送达指定 PTY，不记录输入正文 |
| `POST /:terminalId/resize` | 有效的列数、行数 | 更新对应 PTY 窗口尺寸 |
| `DELETE /:terminalId` | 明确关闭目标 | 报告结束或未完成清理 |

- 浏览器使用支持终端转义序列和自适应尺寸的终端组件。宿主参考 DSH 的 `packages/subprocess/subprocess-local/src/terminal.ts`，用真实 PTY 处理双向输入、输出背压、尺寸变化和受管进程清理。
- 一个会话只属于已验证的用户会话和工程。每次读取、输入、调整和关闭都校验归属。网页遵守同源 Cookie 与 `X-Weave-CSRF` 规则，桌面代理沿用允许列表和宿主内部认证，不向页面暴露桥接凭证。
- 按会话顺序发送输入。无法确定输入是否送达时不自动重发。输出按 UTF-8 增量解码，保留有界内存回滚区。游标超出范围时提示历史输出不完整。慢连接不能无限积累内存。
- 新建、关闭与断开事件订阅是不同操作。关闭工程时停止接收新会话，回收所属 PTY 和受管子进程并报告未完成项。工程迁移前核实活动终端，不悄悄把现有会话切到另一个目录。
- 终端不允许客户端指定任意服务器目录、注入宿主凭据或通过 Agent 工具接口接入。Web 与桌面环境分别验证原生 PTY 启动、打包和清理。

## 4. Git 文件清单

`GET /workspaces/:id/git/changes` 只读取当前工程的文件级状态，不触发初始化或提交。原基线和交付接口保留仓库根目录要求。

服务端从已授权工作区解析实际工程目录，识别所属工作树。查询范围以工程目录为界，不接受客户端指定其他目录。按完整路径组件判断归属，避免 `app/` 误匹配 `app-old/`。使用可区分文件名边界的状态数据，包含空格、换行或中文的路径均保持原值。对重命名的两端分别核对范围，跨界时按[工程目录规则](../guides/workspace.md#21-工程是仓库子目录时)只返回范围内一端。

响应只含清单所需的仓库状态与文件项。文件项包含工程相对路径、暂存区和工作区状态及可选的工程内原路径。服务端先过滤再返回，不把上级仓库的完整文件列表交给客户端裁剪。工程目录不可验证时返回明确错误，不扩大查询范围。

## 5. 文档归属

| 行为变化 | 仓库内同步位置 |
| --- | --- |
| 画布、侧卡、输入与历史 | `docs/guides/canvas.md`、`docs/guides/inspector.md`、`docs/guides/interactions.md`、Client README |
| 接口、数据与恢复 | `docs/backend/api.md`、`docs/backend/backend-design.md`、`docs/backend/runs.md`、`docs/backend/resources.md`、HTTP、Core、Projects、DAO 与 Contracts 的包说明 |
| 业务角色、子图和提问 | `docs/backend/agent-prompt-sources.md`、`docs/backend/modules.md`、Workflow Modules 专题、Workflow、Runtime 和 Tool Ask User 说明 |
| 终端及跨包变动 | `docs/guides/workspace.md`、桌面应用说明、`packages/README.md`、`docs/development/architecture.md`、依赖清单与打包配置 |
| 回归与验收 | `docs/development/testing.md`、`docs/development/acceptance.md`、相关包测试与 `tests/integration` |
