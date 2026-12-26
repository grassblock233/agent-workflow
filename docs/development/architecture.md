# Weave 架构与包分工

本文描述一次本机运行如何跨越工作台、图调度、Agent 和存储，并列出各包的依赖边界。进程生命周期见[本机运行服务](../backend/backend-design.md)，操作步骤见[运行与交付](../guides/run-and-deliver.md)，验收场景见[测试策略](testing.md)。

## 1. 一次运行由谁推进

[Web](../../apps/web/README.md) 挂载工作台。[Server](../../apps/server/README.md) 在回环地址提供页面和 API。浏览器可以在任务执行期间关闭，运行服务负责调度与恢复。

工作流引擎按连线调度节点。主持人点名、审查退回等流程由 `workflow-modules` 管理，模块和普通节点共用同一套 Agent 运行机制。群聊复用主持式讨论；编排器提交计划，团队按获准版本执行。Runtime 核对实例身份和工具权限。

```mermaid
flowchart TD
    UI["Web UI · 工作台与画布"] -->|REST 命令| H["http · 路由与事件传输"]
    H -->|SSE 进度| UI
    H -->|命令与查询| Core["core · 应用服务"]
    Core -->|已提交事件| H
    Core -->|工程资源与运行镜像| Proj["projects · 工程管理"]
    Proj --> Files[(".weave · 工程目录")]
    Core -->|组装执行环境| R["runtime · 节点执行环境"]
    Core -->|受审交付| Del["delivery · 受审交付"]
    Core --> W["workflow · 图调度"]
    Core --> D["dao · 运行存储"]
    Core --> Log["log · 轨迹与诊断"]
    Core --> Term["terminal · 工程终端"]
    D --> DB[(SQLite)]
    Proj --> D
    Del --> D
    Del --> M
    Del --> Git[("Git · 受审提交")]
    W -.->|提交检查点回调| Core
    W -.->|调用已注册处理器| R
    R --> M["workflow-modules · 复杂流程"]
    R --> A["agent-node · Agent 循环"]
    R -->|独立工具节点| T["tool · 工具执行器"]
    M --> A
    M --> T
    A --> C["context · 实例上下文"]
    A --> L["llm-api · 模型调用"]
    C -->|压缩上文| L
    A --> T
    T --> F["文件"]
    T --> S["Shell"]
    T --> Q["询问用户"]
    T -.-> Team["tool-agent-manage · 成员管理"]
    Team -.->|调用宿主能力| R
    classDef main fill:#edf2ff,stroke:#88a7ef,color:#203659
    classDef store fill:#f3edff,stroke:#aa8ce8,color:#49306e
    class Core,Proj,R,Del,W,M,A,T,Team main
    class D,DB,Files,Git,C store
```

实线表示运行时调用或消息传递。虚线表示宿主注入的能力，包括运行存储接口和可选的角色管理操作。工具执行结果由 Agent 按调用 ID 写回自己的上下文。

| 层次 | 谁作决定 | 何时交还控制 |
| --- | --- | --- |
| 应用 | Core 接收命令、绑定本次资源并提交检查点 | 启动或唤醒运行后，向界面返回已提交状态 |
| 执行环境 | Runtime 解析处理器，在派发时核对工作区、模型与工具授权 | 向图引擎返回节点结果或等待位置 |
| 工作流 | Workflow 判断依赖、选择分支、调度子图 | 节点完成后检查输出，再推进下游 |
| 工作流模块 | TypeScript 代码决定议题、下一位发言人、计划校验或工作树准备 | 返回结果、保存等待位置或报告失败 |
| 单个 Agent | Agent Loop 决定何时请求模型、执行工具、整理上下文 | 自然结束或显式完成后交回调用结果 |

## 2. 如何选择节点

- 角色、模型、指令或工具不同，配置同一种 `agent` 节点。审查者可以只读，编码者可以申请写入。
- 固定执行一次操作，使用 `tool`。挂载给 Agent 的工具仅供模型选择。
- 用户需要改动阶段顺序或连线，使用可编辑的 `subgraph`。编排后才能确定的任务依赖也用子图，按轮次生成。
- 内部控制依赖运行中的业务状态，使用 `module`。主持人可以换人发言，用户在画布上只需配置参与者和轮次。普通辅助函数直接留在所属模块。
- 需要多名成员共同完成任务时使用编排器。执行者在认领任务并进入工作调用后取得相应工作树的写入权，改派或关闭前收回。

[图引擎](../../packages/workflow/README.md)还提供开始、结束和条件节点。工作流定义只使用注册的节点类型。角色、模型和工具在启动时绑定，运行中的权限仍由宿主核对。编辑资源不改写运行快照。取消作用于整次运行；系统暂停由运行服务在条件恢复后重新核验并继续，等待用户只阻塞相关调用。

## 3. 工作流之间的调用

[需求分析](../../templates/workflows/requirement-analysis/text.json)在一个组合实例中将群聊的需求原文交给普通 Agent「设计规格编写者」。审查团可选，添加后每轮独立讨论。需要在同一次执行中使用另一张图时，通过 `call` 引用工程工作流。根运行结束后不会创建其他运行。

编排器和编码 Agent 各自绑定系统提示词、模型、工具和独立上下文。下图以一个编码任务为例。

```mermaid
flowchart TD
    P["编排提示词、模型与独立上下文"] --> Planner["编排器 Agent"]
    PT["任务草稿、文件读取、用户提问"] --> Planner
    Planner -->|提交并校验| Plan["已提交计划"]
    Plan -->|按配置确认| Graph["激活团队"]
    Graph -->|任务依赖就绪| Tree["执行模块准备 Git 工作树"]
    Tree -->|任务、验收条件与工作目录| Coder["编码 Agent"]
    C["编码提示词、模型与独立上下文"] --> Coder
    CT["文件与 Shell 工具"] --> Coder
    Coder -->|在工作树中修改代码| Changes["代码变更与提交"]
    Coder --> Report["任务总结与验证结果"]
    Changes --> Review["宿主合并、编排器总结与独立审查"]
    Report --> Review
    classDef agent fill:#edf2ff,stroke:#88a7ef,color:#203659
    class Planner,Coder agent
```

任务依赖、负责人推荐和验证方法来自获准计划；执行期补充任务只能复用批准范围并保留原计划摘要。用户需要文件时在图中显式连接写文件节点。

角色原文定义稳定职责，模型请求使用按[角色与可见工具组装的系统消息](../backend/agent-prompt-sources.md#2-系统消息组装)。任务、验收要求和前置成果作为本次调用输入。每个实例独立积累上下文。画布记忆池由同一帧内的 Agent 按连线授权主动访问。程序维护依赖、版本和提交证据。审查通过后的文件从受审提交读取，更新用户分支还需要[快进确认](../backend/api.md#11-应用到当前分支)。

## 4. 包分工与源码依赖

工程使用 TypeScript 严格模式、ESM 和 npm workspaces，三个应用与二十六个私有包共用根锁文件。§1 的箭头表示运行时调用。跨包从公开入口导入。只有 Core 可跨包引用 `@weave/runtime/host`。Web 只引用 Client，Server 引用 Core 与 HTTP；Core 与 HTTP 分别使用 Terminal 管理会话和挂载终端路由，客户端只保留同形类型与请求封装，不依赖 Node 终端实现。桌面应用的 Host 入口经 `@weave/server/factory` 与 `@weave/llm-api` 等公开入口装配，主进程与预加载只引用本包源码。公共请求、响应和视图类型由 Contracts 统一声明，[包边界测试](../../tests/integration/package-boundaries.test.ts)按源码解析公开入口与依赖方向。

前端界面层由 shadcn 以 `base-rhea` 风格生成到 `packages/client/src/components/ui`，跨功能组合放在 `components/patterns`，通用渲染与状态能力放在 `lib`；样式只从 `packages/client/src/index.ts` 导入 `styles/app.css`，由 Tailwind CSS v4 在根 [Vite 配置](../../vite.config.ts) 生成，Inter Variable 字体随构建打包并由 `app.css` 引入。客户端只保留 `styles/app.css`、`styles/react-flow.css` 与 `styles/markdown.css` 三份样式，不再维护页面专属 CSS 或兼容变量层。`@` 解析到 `packages/client/src`，根 [tsconfig](../../tsconfig.json) 提供同名映射，组件配置在 `packages/client` 的 `components.json` 与 `tsconfig.json`。首屏外观由 [apps/web/src/appearance.ts](../../apps/web/src/appearance.ts) 打包为 `appearance.js`，与客户端外观模块共享解析规则；`@weave/client/agent-tools` 不加载页面样式。分层、令牌与组件约定见[界面体系](../guides/ui-system.md)。

| 包 | 维护的能力 | 可引用的项目包 |
| --- | --- | --- |
| [client](../../packages/client/README.md) | 欢迎页、工程外壳、画布、群聊、审批，以及桌面导航适配器与标题栏外壳 | 以 `import type` 引用 `@weave/contracts`，从 `@weave/workflow/graph` 复用纯图校验；不依赖 Electron |
| [contracts](../../packages/contracts/README.md) | 客户端、Core 与拆出包共用的公开请求、响应和视图类型 | 只引用 workflow、agent-node、system-prompt、tool、llm-api 的类型 |
| [core](../../packages/core/README.md) | 应用服务、工程与运行协调、事务调度、宿主适配器、能力装配、工程终端、Git 清单与事件源 | projects、runtime、delivery、dao、workflow、workflow-modules、contracts、agent-node、tool、tool-file、llm-api、log、skill、skill-filesystem、tool-skill、mcp-client、mcp-manager、terminal |
| [delivery](../../packages/delivery/README.md) | 受审 Git 结果核验、受审文件与差异读取 | contracts、dao、workflow-modules |
| [http](../../packages/http/README.md) | Express 应用、会话与来源校验、REST 路由、终端事件与读取、桌面只读定位查询、SSE 编码与背压 | core、terminal |
| [projects](../../packages/projects/README.md) | 工程生命周期、跨进程工程锁、目录迁移、`.weave/` 单份资源与公开运行镜像、资源库、模板与本机状态 | contracts、dao、workflow、agent-node |
| [runtime](../../packages/runtime/README.md) | 节点处理器注册与执行、Agent 调用宿主、成员与记忆池、图编辑、运行投影 | contracts、workflow、workflow-modules、agent-node、context、system-prompt、tool 与工具包、llm-api、log |
| [workflow](../../packages/workflow/README.md) | 图定义、依赖、节点执行与存储接口 | 无 |
| [workflow-modules](../../packages/workflow-modules/README.md) | 主持讨论、任务板、认领与改派、独立审查和 Git 工作树 | workflow、agent-node、tool |
| [agent-node](../../packages/agent-node/README.md) | 实例、调用与模型步骤 | context、llm-api、system-prompt、tool |
| [system-prompt](../../packages/system-prompt/README.md) | 基础指导与纯函数提示词组装 | 无 |
| [context](../../packages/context/README.md) | 消息估算、压缩和历史切分 | llm-api |
| [llm-api](../../packages/llm-api/README.md) | 模型请求与协议转换 | 无 |
| [tool](../../packages/tool/README.md) | 工具定义、授权、批次与交互 | system-prompt（类型） |
| [tool-file](../../packages/tool-file/README.md) | 搜索、读取、写入和补丁 | tool |
| [tool-shell](../../packages/tool-shell/README.md) | 本机命令和进程管理 | tool |
| [tool-ask-user](../../packages/tool-ask-user/README.md) | 业务提问和答案结算 | tool |
| [tool-agent-manage](../../packages/tool-agent-manage/README.md) | 宿主可注入的角色管理与成员管理操作 | tool |
| [skill](../../packages/skill/README.md) | 技能来源、候选、目录与绑定解析 | 无 |
| [skill-filesystem](../../packages/skill-filesystem/README.md) | 受限目录扫描、安全 YAML、确定性快照、监听与受管写入 | skill、yaml |
| [tool-skill](../../packages/tool-skill/README.md) | 按实例绑定的技能加载与资源读取工具 | skill、tool |
| [mcp-client](../../packages/mcp-client/README.md) | MCP stdio 与 Streamable HTTP 连接、目录发现、调用与结果转换 | 官方 MCP SDK |
| [mcp-manager](../../packages/mcp-manager/README.md) | MCP 当前配置、写入校验、凭据解析、连接用途、重连与清理阻塞 | mcp-client |
| [terminal](../../packages/terminal/README.md) | 按工程与用户会话管理的交互终端：真实 PTY 或降级 shell、输入顺序、输出回滚与游标、尺寸、进程树清理 | node-pty |
| [dao](../../packages/dao/README.md) | SQLite 事务、回执和检查点 | 无 |
| [log](../../packages/log/README.md) | 轨迹、脱敏与诊断 | 无 |

通用工具包定义调用与等待。讨论主持人通过模块提供的 `create_participant` 邀请成员。编排器须有 `agentManage` 授权，计划、认领与改派由[团队模块](../../packages/workflow-modules/README.md)维护，成员不能创建团队或子编排器。普通节点的工具授权与团队身份分开校验。

技能与 MCP 由 [Core 的能力适配器](../../packages/core/src/capabilities.ts) 装配：技能目录来自 `skill-filesystem`，按实例加载通过 `tool-skill`，MCP 连接通过 `mcp-client` 与 `mcp-manager`。Core 以 `CapabilityHost` 窄接口把准备、工具、可见性、策略与释放交给 Runtime，不把连接、凭据或文件系统带进 Runtime。角色文件只保存逻辑绑定，本机服务配置与凭据留在本机状态，工程工作区保存绑定与授权；运行开始时固定能力快照，实例状态保存已加载集合。设计取舍见[能力包与运行时](../../.agents/notes/implemented/architecture/2026-12-19-capability-packages-and-runtime.md)与[能力授权与恢复](../../.agents/notes/implemented/architecture/2026-12-19-capability-authorization-and-recovery.md)。

## 5. 跨包问题从哪里查

| 问题 | 入口 |
| --- | --- |
| 等待结束后执行工具还是直接结算？ | [工具批次](../../packages/tool/README.md)与[外部效果核对](../backend/api.md#7-外部操作核对) |
| 一条分支失败，汇合节点能否启动？ | [图调度](../../packages/workflow/README.md) |
| 旧审批和交互修订如何区分？ | [身份与版本](../backend/api.md#1-身份与版本)与[业务模块](../../packages/workflow-modules/README.md) |
| 模型超窗、断流或事件丢失后怎样恢复？ | [上下文预算](../../packages/context/README.md)、[模型中断](../backend/api.md#8-运行中断系统暂停与终止)与[浏览器同步](../reference/browser-sync.md) |

## 6. 工程目录与运行入口

工作台以工程目录组织工作流。`.weave/` 是工程清单、当前工作流、当前角色与公开运行镜像的持久来源；本机 SQLite 保存目录授权、供应商模型、当前全局资源与实时运行检查点。启动工程运行时，[Core](../../packages/core/README.md#工程目录与工程-api) 调用 Projects 合并本机资源与工程文件，绑定本次运行使用的资源内容，交给同一套图引擎、Agent 和工具运行时。工程标识同时是本机工作区记录 ID，目录授权和“应用到当前分支”均按该标识检查工作区。设计取舍见[工程目录决策](../../.agents/notes/implemented/architecture/2026-12-17-project-directory-model.md)。

同一工程目录在 Web 服务与桌面 Host 之间由根目录跨进程锁互斥：`Projects` 持有 `ProjectLeaseRegistry`，页面编辑会话、运行、恢复、写入与目录迁移分别持有引用；写入前核对路径、锁描述符与工程清单身份。运行引用由 Core 在启动前取得并持续到终态、检查点与镜像写入或外部操作核对完成，恢复先按工程取得引用再执行文档、文件操作锁和调度恢复。具体协议、失败码与兼容边界见[工程互斥决策](../../.agents/notes/implemented/architecture/2026-12-19-project-lease-protocol.md)。

工程创建、目录迁移、复制件检测与缺失依赖检查由 [@weave/projects](../../packages/projects/README.md) 的 `Projects` 负责，操作说明见[工程与欢迎页](../guides/projects.md)，界面见[工程工作台](../guides/workbench.md)。Core 注入目录授权、业务表单与模块元数据，并持有运行快照、轨迹归档与清理。运行操作见[画布与运行控制](../guides/canvas.md)与[运行生命周期与快照](../backend/runs.md)。

本机 REST 与 SSE 入口由 [@weave/http](../../packages/http/README.md) 组装。[Server](../../apps/server/README.md) 提供按显式配置装配、监听和关闭的服务工厂，Web 入口负责读取 `.env`、解析命令行、挂载 Vite 或静态页面并处理进程信号；工厂边界见[服务工厂决策](../../.agents/notes/implemented/architecture/2026-12-19-server-factory.md)。Core 可以在没有 Express 的进程中使用，路由与事件传输由 HTTP 包接入。

## 7. 桌面应用与 Host 边界

[桌面应用](../../apps/desktop/README.md) 复用同一套工作台构建产物和 Core 服务，但不复用 Web 入口的 `.env`、数据库、本机状态或进程信号。Electron 主进程负责单实例、XDG 私有目录、窗口表与工程窗口路由、标题栏命令分发、草稿协调、故障页、窗口几何、原生目录/定位/下载、托盘与系统通知、统一退出与恢复协调；随包 Host 作为独立 Node 进程运行 Server 工厂，初始化并恢复 Service 后才报告就绪。主进程与 Host 通过私有 IPC 交换 hello、init、ready、fatal、notice 与退出控制消息，浏览器和页面不接触该通道。

```mermaid
flowchart LR
    Menu["Linux 应用菜单"] --> Main["Electron 主进程 · 单实例、窗口表、标题栏命令、故障页"]
    Main -->|"contextBridge 限量方法"| Preload["预加载脚本"]
    Preload --> Pages["固定来源页面 · weave-app://app/"]
    Pages -->|"导航适配器与桌面外壳"| Client["@weave/client · 欢迎页、工程窗口、标题栏"]
    Main -->|"协议静态资源"| Pages
    Pages -->|"同源 /api/v1/ 请求"| Main
    Main --> Local["本地加载页与故障页"]
    Main <-->|"私有 IPC · 控制协议与 init 凭证"| Host["桌面 Host · 桥接鉴权、Electron Node 模式"]
    Host --> Factory["@weave/server/factory"]
    Factory --> Core["core · 应用服务"]
    Core --> Projects["projects · 工程管理与跨进程锁"]
    Core --> DB[("桌面数据目录 · SQLite")]
    Projects --> Files[(".weave · 工程目录")]
    Main --> XDG["平台配置/数据/状态/缓存"]
    Host --> XDG
    Web["浏览器"] -->|"Web 入口"| Server["apps/server · 独立 Web 服务"]
    Server --> Factory
    Server --> WebStore[("Web 本机数据")]
```

桌面主进程在 `src/main/`，预加载在 `src/preload/`，Host 在 `src/host/`，共享协议与脱敏日志在 `src/shared/`。主进程与预加载由 esbuild 打成仅保留 Electron 外部依赖的 CJS；Host 打成 ESM 并随包携带 Web 构建、模板、页面、图标、许可证与资源清单。仅在 Linux x64 主机本地生成 amd64 DEB，输出到独立的 `release/desktop`，不覆盖根 `dist`；构建入口与允许清单见[桌面构建决策](../../.agents/notes/implemented/process/2026-12-19-desktop-build-and-deb.md)，Host 运行时与私有目录边界见[桌面 Host 决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-host-runtime-and-xdg.md)。

桌面页面固定由主进程注册的 `weave-app://app/` 提供：静态资源只从随包资源清单读取，`/api/v1/` 请求由主进程代理到本次 Host。代理只在私有内存中持有该代 Host 的会话 Cookie，向页面只返回 CSRF，并按允许列表转发方法、路径、查询、请求体、CSRF、幂等键与 `Last-Event-ID`，清除页面传入的 Cookie、授权头、代理头与逐跳头；SSE 与下载保持流式，重定向不自动跟随。主机停止、重启或换代时，旧代会话与在途连接立即失效，页面保留内存草稿并由恢复入口重新建立连接；具体规则见[桌面应用](../../apps/desktop/README.md#通信与代理)。

桌面 Host 经工厂以 `auth: 'bridge'` 启动，每次启动由主进程经私有 IPC 下发 32 字节随机凭证，Host 在来源检查、JSON 解析与 session 之前校验内部凭证头；普通 Web 实例不接受该头作为认证替代，原有来源、会话与 CSRF 规则不变。主进程与 Host 的内部就绪检查也通过凭证访问 `/api/v1/session` 与 `/api/v1/projects/recovery`。桌面与 Web 打开同一工程目录时的写入互斥继续由 [工程目录模型](../../.agents/notes/implemented/architecture/2026-12-17-project-directory-model.md) 与[工程锁协议](../../.agents/notes/implemented/architecture/2026-12-19-project-lease-protocol.md) 约束，不依赖桌面私有目录或 Electron 单实例锁。桥接鉴权、固定来源与代理的取舍见[桌面通信决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-transport-bridge.md)。

多窗口由主进程与客户端导航适配器共同约束。`packages/client` 中的 `ProjectApp` 通过可注入适配器获取路由：浏览器继续使用 hash；桌面检测到 `window.weave` 后改用桌面适配器，欢迎页的进入动作交给 `activateProject`，工程窗口只接受本工程路由，跨工程导航改为请求主进程打开或聚焦目标工程窗口。主进程先用 Host 只读 API 核对工程存在、真实目录与清单身份，再按工程 ID 与实际路径去重建窗；新窗口首帧成功后才隐藏欢迎页，临时编辑引用由欢迎页回收。显式关闭工程先处理草稿与运行占用，再释放编辑引用，成功后销毁窗口并显示欢迎页。窗口草稿通过 `DraftCoordinator` 与页面 RPC 查询、保存或放弃，供统一退出流程复用；细节见[桌面窗口模型](../../.agents/notes/implemented/feature/2026-12-19-desktop-window-model-and-navigation.md)。

桌面交互由页面渲染的自定义标题栏与主进程原生能力组成。标题栏、菜单与快捷键只依赖桥接和 `@weave/client`，浏览器不加载 Electron；`Ctrl+O/S/W/Q` 在主进程统一处理并在页面未拦截时兜底，编辑命令按输入框或画布焦点分别调用原生文本编辑或编辑器动作。原生目录选择按窗口合并请求，原生文件定位先由 Host 只读解析真实路径、主进程复核归属与目录包含关系后再交给系统文件管理器；下载沿用 Electron 默认保存对话框，同时核对下载地址与发起方来源并把结果发给发起窗口；窗口位置按角色/工程保存并在恢复前核对显示器工作区，系统配色经窗口状态广播到标题栏、工作台、加载页与故障页。取舍见[桌面标题栏与原生交互](../../.agents/notes/implemented/feature/2026-12-19-desktop-titlebar-and-native-interactions.md)。

托盘、系统通知、统一退出与恢复协调器已在主进程中接入：`TrayController` 按 StatusNotifier 宿主与本进程指示器判定可用性并接管窗口关闭拦截，隐藏窗口在托盘消失时回退到任务栏；`NotificationCoordinator` 消费 Host 提交后的通知意图，按工程/运行/类型/交互或终态序号去重、处理聚焦抑制并在系统通知不可用时回落待处理数量，点击经 `showRun` 定位运行或待办；`QuitCoordinator` 合并所有退出入口，串起草稿复核、真实退出摘要、`prepareStop` 后二次检查、`resume` 与 `stop` 等待，并在强制退出前二次确认风险；Host 故障与渲染器崩溃经 `RecoveryCoordinator` 合并为一次提示或窗口局部重载。退出准备期间通过 `beforeOpenWindow` 与新运行请求门禁阻止新增工作，Host 停止并回报后才销毁托盘并退出。具体契约、取舍与未验证项见[桌面后台与生命周期](../../.agents/notes/implemented/architecture/2026-12-19-desktop-background-lifecycle.md)与[桌面应用](../../apps/desktop/README.md#后台任务托盘与退出)。
