# @weave/desktop

织序 Weave 的 Linux 和 Windows 桌面外壳与随包 Host。本包负责单实例、应用私有目录、多窗口与工程窗口路由、自定义标题栏与菜单、原生目录/定位/下载、窗口几何与主题、Host 子进程生命周期、固定来源协议与通信代理、托盘与系统通知、统一退出与异常恢复，以及主进程、预加载脚本和 Host 的构建与 DEB、NSIS 打包。公共工作台见 [@weave/client](../../packages/client/README.md)，Web 服务入口见 [@weave/server](../../apps/server/README.md)，工程终端与 Git 清单行为见[工程终端与 Git 变更](../../docs/guides/workspace.md)，进程与包边界见[架构说明](../../docs/development/architecture.md#7-桌面应用与-host-边界)。

## 进程与启动

主进程在创建窗口和启动 Host 前取得 Electron 单实例锁。第二实例向主实例发送激活意图后退出；主实例恢复最近聚焦的有效窗口，没有窗口时创建欢迎页。主进程不读取 Web 的 `.env`、数据库、最近工程或供应商密钥。

Linux 的 XDG 四个根只接受绝对路径，未设置、空值或相对路径回退为 `~/.config/weave`、`~/.local/share/weave`、`~/.local/state/weave` 与 `~/.cache/weave`。Windows 使用 `%APPDATA%\weave` 保存配置，数据、状态、缓存分别位于 `%LOCALAPPDATA%\weave` 下的 `data`、`state`、`cache`。对应环境变量缺失或不是完整绝对路径时，分别使用用户主目录下的 `AppData\Roaming` 和 `AppData\Local`。

`desktop.json` 与桌面偏好位于配置目录，`workflows.sqlite`、`recent.json`、`credentials.json` 位于数据目录，持久 Chromium 配置位于其 `electron/` 子目录，日志与任务工作树位于状态目录，可丢弃缓存位于缓存目录的 `electron/`。Windows 私有目录继承用户目录 ACL，Linux 私有目录按 0700 创建，权限过宽的已有目录会尝试修复并记录；损坏的 `desktop.json` 保留原件并显示故障页，在重新读取成功前拒绝覆盖。Host 通过配置消息收到这些绝对路径，不使用工作目录或环境变量推导位置。

冷启动顺序如下：

1. 创建只依赖随包本地资源的加载窗口，并在默认持久会话中注册固定来源 `weave-app://app/` 的协议处理器。
2. 主进程生成本次启动代号 generation 与 32 字节随机凭证，以 Electron Node 模式启动 Host（`ELECTRON_RUN_AS_NODE=1`）。凭证只经私有 IPC 的 `init` 下发，不进入命令行、环境变量、URL 或日志。
3. Host 发送 `hello`，校验协议版本与世代后接收一次 `init`，校验模板、数据库与目录权限，调用 `@weave/server/factory` 以 `auth: 'bridge'` 和 `init` 凭证完成 Service 装配和恢复，监听 `127.0.0.1` 的系统分配端口，再用凭证访问 `/api/v1/session` 与 `/api/v1/projects/recovery` 生成恢复摘要，最后报告 `ready`（端口与恢复摘要）。
4. 主进程校验代号、端口、子进程 PID 与请求编号，用凭证验证会话可用性并把该代 Host 绑定为代理目标，然后加载 `weave-app://app/`。

启动等待 30 秒，失败或超时显示本地故障页，给出阶段、稳定错误码、诊断编号、日志目录，以及重试、打开日志目录、退出三个动作。重试会先通过 `prepareStop`/`stop` 或强制终止确认旧 Host 已退出，再建立新世代。Host 在父进程断连、收到 `SIGTERM`/`SIGINT` 或正常 `stop` 时关闭监听并退出。正常关闭窗口按托盘可用性隐藏或最小化；所有退出入口汇入统一退出流程，`window-all-closed`、`before-quit` 与桥接 `requestQuit` 不再直接结束进程。

控制消息定义、解析校验和状态机位于 `src/shared/control.ts`。协议版本为 `1`，状态依次为 `starting`、`ready`、`preparing`、`stopping`、`stopped`，异常退出或协议错误进入 `fault`。`inspectQuit` 与 `prepareStop` 读取 Core 的真实退出摘要：`activeRuns` 是非终态根运行总数，暂停、待审批、待处理交互与后台进程为可重叠子集，另有涉及工程与逐运行列表；查询失败或未知时保持 `null`/`known: false`，主进程按无法确定处理。`prepareStop`/`resume`/`stop` 在 Host 侧冻结新写入、排空已接收有限请求并幂等关闭 Service；`Service.close()` 同时结束 Host 持有的工程终端会话。Host 提交后的通知意图经 `notice` 消息交给主进程。Host 以 `bridge` 鉴权启动；`bridge` 在来源检查、JSON 解析与 session 之前校验内部凭证头，普通 Web 模式不注册该分支，也不接受该头替代会话或 CSRF。主进程与 Host 的内部就绪检查通过凭证访问 API，不再建立普通本机 Web 会话。

## 通信与代理

### 固定来源与静态资源

主进程把 `weave-app://app/` 注册为标准、安全、支持 fetch 与流式响应的协议，并只在应用默认持久会话中处理固定主机 `app`。页面不能通过其他主机、协议、用户信息或端口进入该处理器；加载页与故障页继续从本地 `pages/` 读取，不依赖协议或 Host。

静态请求只在本包 Web 资源清单登记的范围内读取 `resources/web/` 文件。路径中的点段、百分号编码、反斜杠、空段、控制字符、未知主机与未登记资源一律拒绝；缺失脚本或样式返回 `404` 文本，不回退为 `index.html`。HTML 响应附带内容安全策略，脚本、样式、字体与 API 连接限定为 `self`，并保留 React 内联样式所需的 `style-src 'unsafe-inline'`。`pages/index.html` 只作为无协议入口时的本地骨架占位保留。

### API 代理与会话

只有 `/api/v1/` 下的合法路径交给当前 Host 代理。代理固定连接已验证的回环地址与端口，只转发 `GET`、`HEAD`、`POST`、`PUT`、`DELETE`，保留原始查询参数；请求体只接受 `application/json`，上限 4 MB。页面传入的 `Cookie`、`Authorization`、代理头、逐跳头与 `Sec-Fetch-*` 不转发；代理按允许列表补充 `X-Weave-CSRF`、`Idempotency-Key` 与 `Last-Event-ID`，依据实际 Host 地址构造 `Host` 与 `Origin`，再添加内部凭证头。上游重定向不自动跟随，任何 `3xx` 都转为 `502` 的 `HOST_REDIRECT_BLOCKED`，不向页面返回 `Location`。

主进程在私有内存中保存该代 Host 的 `weave_session` 与 CSRF。页面 `GET /api/v1/session` 只得到 `{"csrf"}`；后续请求由代理补上会话 Cookie。上游 `Set-Cookie`、内部头、逐跳头与可触发新导航的响应头会被过滤，状态码、业务错误体、内容类型、`Content-Disposition` 与长度保持不变。上游以 `SESSION_REQUIRED` 拒绝时，代理清除已存会话，下一次 `GET /api/v1/session` 用凭证重新建立；页面通用 Cookie 存储始终不出现内部会话。

Host 停止、重启、换代或意外退出时，该代代理立即清空会话并中止所有在途请求与事件流；旧代请求返回 `503` 与 `{"code":"HOST_UNAVAILABLE"}`。代理不可达、会话建立失败或上游连接断开时同样返回该错误，页面可据此停止新写入并显示恢复入口。运行中的 Host 意外退出时，主进程保留已加载的业务页面与内存草稿，只回收代理并通过恢复协调器合并为一次“重试/退出”提示；重试会在旧进程退出后建立新世代、重新取得会话并继续使用原页面。单窗口渲染器崩溃只影响该窗口，详见[后台任务、托盘与退出](#后台任务托盘与退出)。

### 流式事件与下载

SSE 响应保持 `text/event-stream`、原事件边界与增量到达，不先聚合正文；`after` 查询与 `Last-Event-ID` 原样透传，事件顺序、缺口处理、`snapshot.required` 与重连语义仍由既有客户端和 `stream.ts` 维护。页面读取端取消、窗口关闭或切换运行会取消代理响应流并中止上游连接；向上游的背压通过 Web 流传递，不新增轮询通道。

下载响应同样流式透传，保留状态码、`Content-Type`、`Content-Disposition`、长度与内容。页面创建的 Blob 下载继续可用；下载策略同时核对下载 URL 必须为 `weave-app://app/` 或该来源创建的 `blob:`，发起方来源必须为 `weave-app://app`，外部 URL 与 `data:` URL 不进入下载流程，也不会被当作外部导航。保存位置、原生保存对话框与取消后的临时文件清理由 Electron 默认下载流程处理；进度与取消/完成/失败结果只发送给发起下载的窗口，日志不记录保存路径。

### 工程终端

工程终端由 Host 内的 [@weave/terminal](../../packages/terminal/README.md) 管理，页面通过代理访问 `/api/v1/projects/:id/terminals` 及其事件流，沿用会话 Cookie、CSRF 与代理允许列表规则。终端会话绑定 Host 代次的登录会话与工程；Host 换代、重启或停止后旧会话列表为空，不伪装为在线。关闭工程或迁移目录时 Host 先结束所属终端并报告未完成清理；服务停止时回收全部会话。终端输入、输出、环境与窗口尺寸不进入运行快照、轨迹、诊断日志、通知或退出摘要，退出摘要的“后台进程”只统计 Agent 的后台 Shell 操作。桌面端真实 PTY 的打包条件见[打包与标识](#打包与标识)。

## 窗口与路由

主进程维护至多一个欢迎窗口、一份工程窗口表与最近聚焦顺序。窗口记录包含窗口 ID、角色、Host 核验后的工程 ID、真实目录身份（`realpath`）、工程名、编辑引用状态、原生显示状态与最近路由；欢迎页记录单独保存。启动默认显示欢迎页，不自动批量重开上次工程；第二实例激活最近聚焦的有效窗口，没有窗口时创建欢迎页。

欢迎页的新建、打开与最近记录重新定位先由 Host 完成创建/打开校验并取得临时编辑引用；桌面导航适配器再把工程 ID 交给 `activateProject`。主进程通过只读 GET `/api/v1/projects/:id` 核对工程存在、名称与真实目录，读取 `.weave/project.json` 确认清单 ID，再决定窗口。工程窗口以隐藏状态创建并加载 `weave-app://app/#project/<工程 ID>/[workflow/<工作流 ID>]`；`ready-to-show` 或非 `about:blank` 的 `did-finish-load` 到达后显示工程窗口、聚焦并隐藏欢迎页。加载失败或超时销毁临时窗口，欢迎页保持可见与表单状态；欢迎页在成功或失败后都释放自己持有的临时编辑引用（成功路径待工程窗口取得自己的引用后再释放）。

窗口按 Host 核验结果去重：同一工程 ID 与真实路径聚焦已有窗口并按需切换工作流；同一工程 ID 但路径不同时，旧目录仍持有同一清单则保留原窗口并返回 `PROJECT_ALREADY_OPEN`，旧目录已无该清单则按目录迁移更新登记；同一真实路径的另一个工程 ID 聚焦已有窗口并返回 `DIRECTORY_ALREADY_OPEN`。打开请求在主进程串行化，后到请求合并为聚焦已有窗口；失败不留下进行中记录。

桌面客户端通过可注入导航适配器工作：浏览器继续使用 `parseHash` 与 `projectHash`；桌面欢迎页的进入动作只调用 `activateProject`，不写 hash；工程窗口以初始 hash 作为登记工程，窗口内工作流、视图与运行仍以 hash 表达。尝试导航到其他工程时改为调用 `activateProject` 并保持当前窗口路由；直接改动 hash 会被适配器恢复。主进程在页面加载与页内 hash 变化时再次核对路由，发现与登记工程不一致时发送导航命令恢复，仍未恢复则回退到窗口登记地址；欢迎页窗口不接受工程 hash。

显式关闭工程时，客户端先刷新运行摘要：仍有非终态运行或待处理交互时显示“关闭后任务会继续，当前工程仍由桌面版占用”，提供返回工程与继续关闭。随后释放当前页面的编辑引用；服务端在关闭工程时同时结束所属终端会话并在响应中返回清理结果。释放成功才请求主进程先显示/聚焦欢迎页再销毁工程窗口，释放失败保留窗口、编辑句柄与续约并显示重试弹窗。欢迎页读取 `/api/v1/runs`，把非终态或仍有待处理交互的运行按工程聚合为“后台任务”，提供返回工程入口。

工程窗口的草稿通过受限 RPC 与主进程交互：主进程发送 `dirty-tabs`、`save-dirty` 或 `discard-dirty`，页面用 `window.weave.respond(requestId, result)` 回复，只有发起窗口可以完成请求；`DraftCoordinator` 聚合所有工程窗口（含隐藏窗口），超时、失联或结果形状异常返回 `UNCONFIRMED`/`FAILED`。保存逐个标签执行并复用编辑器保存与版本冲突提示，失败时切到失败标签并返回失败 ID 与名称；放弃只在最终确认后清空草稿。该协议不依赖渲染器定时器维持任务，供统一退出流程复用。

## 标题栏、菜单与快捷键

仅桌面适配器启用无边框窗口与页面自定义标题栏；浏览器与 Web 构建不加载 Electron 依赖。标题栏高 36px，包含应用图标、文件/编辑/视图/帮助菜单、截断展示一次的工程名（工程页隐藏 `studio-topbar` 中的标题）与最小化/最大化/关闭按钮。欢迎页只显示文件（新建工程、打开工程、最近工程、关闭窗口、退出）、视图（缩放复位）与帮助，不显示保存、关闭工程、欢迎页、切换侧栏或切换底部面板。窄于 960px 时四个菜单收纳为单个“菜单”入口，系统按钮始终保留。只有空白拖动区带 `-webkit-app-region: drag`，菜单与按钮排除拖动；双击空白区切换最大化；窗口按钮状态来自实际 `windowState` 与 `onWindowState` 推送。

标题栏菜单与快捷键共用应用外壳的动作分发：保存复用编辑器保存；关闭工程复用关闭确认；关闭标签复用标签离开保护；切换侧栏/底部面板复用现有折叠逻辑；欢迎页、关于、日志目录、复制诊断编号与缩放复位由主进程或外壳处理。编辑菜单按焦点分流：输入框、文本域与 contenteditable 通过桥接调用主进程 `webContents` 的撤销、重做、剪切、复制、粘贴、全选；画布通过编辑器动作执行；菜单按当前能力与焦点启用。菜单支持方向键、Home/End、Esc 关闭并归还焦点与点击外部关闭；窄窗口溢出菜单遵循同样的键盘规则。

| 快捷键 | 行为 |
| --- | --- |
| `Ctrl+O` | 调出欢迎页并开始打开工程；取消后焦点回到发起窗口 |
| `Ctrl+S` | 保存当前编辑工作流；复用编辑器保存动作 |
| `Ctrl+W` | 有活动工作流标签时关闭该标签并触发离开保护；无标签时请求关闭窗口 |
| `Ctrl+Q` | 经统一退出入口请求退出 |
| `Alt+F4` | 与标题栏关闭按钮同义，由原生窗口关闭流程处理 |

`Ctrl+O/S/W/Q` 由主进程 `before-input-event` 处理，跳过输入法合成及 Alt/Shift 组合并在处理后阻止页面默认事件；页面只在事件未被主进程拦截时兜底，避免同一按键触发两次。应用菜单保留命令结构但不注册原生加速，物理按键统一经主进程分发；文本与输入法合成仍优先使用原生编辑行为。标题栏菜单与原生按键加速不会重复触发同一动作。

## 原生目录、定位与下载

桌面新建工程、打开工程、最近工程重新定位与工程目录迁移使用所属窗口的原生目录选择器；同一窗口连续触发时复用未结束的请求。取消直接返回，不调用 API，也不清空表单；选择结果仍由 Host 校验目录存在性、可写性与工程身份。原生对话框失败或桥接不可用时回退页面内目录选择，并在弹窗描述中明确提示当前选择方式。工程目录迁移先读取预览，显示旧/新路径、保留内容、需重新授权项、活动运行数与目标占用；确认后才调用迁移接口，成功后原目录保留 `.weave.bak` 备份。

“在文件管理器中显示”只定位当前窗口已登记工程的目录、主进程日志目录，或 Host 已核对的本机文件。主进程向 Host 只读查询 `/api/v1/projects/:id/reveal`：工程返回真实目录；运行只认可工程 `.weave/runs/` 内存在的镜像文件；交付项只认可属于该工程且状态为已写入/保留/另存的 artifact 文件；主进程再次核对清单身份、真实路径位于工程目录内与文件存在后，目录用 `shell.openPath`、文件用 `shell.showItemInFolder`。未知项、不属于当前工程、路径越界或虚拟交付项返回稳定错误码；Git 受审交付文件继续通过下载取得，不把仓库相对路径交给系统打开。工程设置与交付 artifact 行在桌面提供定位入口。

外部链接仅由用户在页面中主动触发，经桥接交给主进程校验为不含用户信息的 HTTP(S) 地址后由系统浏览器打开，不携带应用会话；新窗口、`file:`、`javascript:`、`data:` 与其他协议被拒绝。帮助菜单的“关于织序”显示应用版本、平台架构、Electron 版本、日志目录与当前诊断编号；“复制诊断编号”只把该编号写入剪贴板；“打开日志目录”复用日志目录定位。

## 主题与窗口几何

侧栏底部菜单的“设置” → “通用设置”通过 `setTheme` 请求主进程保存 `system`、`light` 或 `dark` 到 `desktop.json`。主进程验证来源和主题值，保存成功后更新 `nativeTheme.themeSource`。`WindowState.themeSource` 表示用户选择，`theme` 表示实际生效的配色。即使切换前后实际配色相同，窗口也会收到偏好更新。`nativeTheme` 变化时广播给所有窗口；页面把配色写入 `document.documentElement.dataset.theme`，工作台 `tokens.css` 与加载/故障页 `pages.css` 同时提供 `data-theme` 覆盖和 `prefers-color-scheme` 默认值。标题栏、工作台、加载页与故障页共用变量，浅色与深色都提供可见的焦点描边与菜单对比。加载页与故障页的本机标题条由 `pages/chrome.js` 驱动窗口控制、最大化状态与主题同步。

欢迎窗口按角色、工程窗口按工程 ID 把正常尺寸、位置与最大化状态保存到配置目录 `window-state.json`。恢复前在工作区集合上核对可见区域：仍在可见区域时限制到所选工作区；外接屏移除、越界或可见区域过小时回落到主工作区居中；尺寸不低于最小尺寸且不超过工作区。最大化状态随窗口记录恢复。全局布局偏好继续使用现有 `weave.studio.*` 等本机键；打开标签、选区与视口保持各窗口内存状态，不写入跨窗口共享的工程级键。

## 目录布局

| 位置 | 内容 |
| --- | --- |
| `src/main/` | 单实例、平台路径与 `desktop.json`、窗口表与窗口管理（`windows.ts`）、路由格式（`window-route.ts`）、窗口几何（`window-geometry.ts`）、故障页、受限桥接与草稿协调（`bridge.ts`、`draft-coordinator.ts`）、定位核对（`reveal.ts`）、Host 进程与握手、固定来源协议与静态清单（`app-protocol.ts`）、会话与 API 代理（`host-proxy.ts`）、路径规则（`transport-path.ts`）、来源与下载策略、托盘（`tray.ts`、`tray-electron.ts`）、通知（`notifications.ts`、`notifications-electron.ts`）、统一退出与恢复（`quit.ts`、`recovery.ts`、`lifecycle.ts`）、日志与启动收尾（`main.ts`） |
| `src/preload/` | `contextBridge` 暴露的限量 `window.weave` 方法，不暴露 `ipcRenderer`、Node 或通用 IPC |
| `src/host/` | 独立 Host 入口，读取私有 IPC 的 `init`、装配 Server 工厂、报告 hello/ready/fatal、处理停止与父进程断连 |
| `src/shared/` | 桥接类型、控制协议与状态机、脱敏轮转日志、Host 本机就绪探测 |
| `pages/` | 加载页与故障页（本地回退，无内联脚本，声明 CSP）、骨架占位页、故障页脚本、本地页面标题条脚本（`chrome.js`）与样式 |
| `assets/` | 多尺寸应用图标与平台图标源 |
| `electron-builder.yml` | Linux x64 DEB 和 Windows x64 NSIS 的打包配置、应用标识、应用目录与资源允许清单 |
| `scripts/` | 资源构建、解包与平台安装包构建、开发启动、P0-A 运行时探针 |
| `tests/` | 平台目录与配置、协议、日志、窗口表、窗口路由、窗口几何、草稿协调、定位核对、桥接参数、Host 真实子进程握手与 bridge 鉴权、固定来源静态规则、会话/CSRF/SSE/下载代理、Host 换代、故障页、构建清单、DEB 元数据、NSIS 产物与 Electron 多窗口集成 |

根命令 `npm run desktop:build` 生成 `apps/desktop/.desktop-build`：主进程与预加载为 CJS，Host 与工具 Worker 为 ESM，另含 `001.sql`、Web 构建产物、模板、页面、图标、许可证与资源清单 `resources/manifest.json`。`electron-builder` 以该暂存目录为应用目录，输出到独立的 `release/desktop`；根 `dist` 只承担 Web 构建。

## 命令

| 命令 | 行为 |
| --- | --- |
| `npm run desktop:build` | 运行根类型检查与 Web 构建，再把主进程、预加载、Host、Worker 与允许清单内的资源打包到 `apps/desktop/.desktop-build` |
| `npm run desktop:dev` | 构建后以 `.desktop-dev` 下隔离的 XDG 根启动开发实例，设置 `WEAVE_DESKTOP_DEV=1` 使用独立桌面标识，不读取正式用户数据 |
| `npm run desktop:pack` | 重新构建并用 electron-builder 在 `release/desktop` 下生成 `linux-unpacked` 或 `win-unpacked`，供无源码与自动化验证 |
| `npm run desktop:deb` | 重新构建、校验资源清单、生成唯一 Linux amd64 DEB 与 `.sha256`，并用 `dpkg-deb` 检查包元数据与清单 |
| `npm run desktop:win` | 仅在 Windows x64 上生成未签名的 NSIS 安装程序与 `.sha256` |
| `npm run desktop:p0a` | 在当前平台解包目录 的真实可执行程序上以 Node 模式核对运行时版本、SQLite 建表/事务/重开、模板读取，并通过私有 IPC 启动与重启 Host |
| `npm run test:desktop` | 运行 `apps/desktop/tests/*.test.ts`；依赖构建产物或安装包 的用例在对应产物缺失时跳过 |

`desktop:dev` 支持可选环境变量 `WEAVE_DESKTOP_NO_SANDBOX=1`，仅在开发机无法使用 Electron SUID 沙箱辅助程序时为进程追加 `--no-sandbox`；它不改变发布包的窗口安全配置。构建脚本可从任意当前目录调用，命令内部使用仓库根路径。构建清单测试需要先执行 `desktop:build`，DEB 元数据测试需要先执行 `desktop:deb`，Electron 窗口与多窗口冒烟需要构建产物与可用显示会话，缺少条件时对应测试跳过并给出原因；纯单元测试（窗口表、路由、几何、草稿协调、定位、安全与协议）不依赖显示会话。持续集成需要 `dpkg-deb` 才能执行 DEB 元数据断言。

## 打包与标识

欢迎页、工程侧栏和自定义标题栏的节点标志随界面主题切换，配色见[浅色版](assets/icon.png)和[深色版](assets/icon-dark.png)。系统应用图标、窗口图标和托盘图标固定使用浅色版，打包时从 `assets/icons/` 读取对应尺寸。

仅在目标系统的 x64 主机上本地构建，不交叉打包。命令显式关闭自动发布。Windows 在仓库根目录执行以下命令，首次构建需要下载 Electron 和 NSIS 等工具。

```powershell
npm ci
npm run desktop:pack
npm run desktop:p0a
npm run desktop:win
node --import tsx --test apps/desktop/tests/manifest.test.ts apps/desktop/tests/paths.test.ts
```

Windows 产物为 `release/desktop/weave-desktop_<version>_x64.exe` 和同名 `.sha256`。安装向导默认面向当前用户，不请求提权，创建桌面和开始菜单快捷方式。安装程序未签名，系统可能显示未知发布者提示。手动验收时以普通用户安装，从快捷方式启动，检查欢迎页、工程打开与退出重启，再通过系统设置卸载。

应用显示名固定为“织序 Weave”，包名为 `weave-desktop`，Windows 可执行文件为 `weave-desktop.exe`，Linux 为 `weave-desktop`，反向域名标识为 `com.weave.app`。打包配置与暂存的 `package.json` 同时写入 `desktopName: com.weave.app`。Windows 使用同一 AppUserModelID。Linux 启用 `linux.syncDesktopName`，使窗口的 Electron app_id/WM_CLASS、桌面条目 `StartupWMClass` 与安装的 `/usr/share/applications/com.weave.app.desktop` 一致。DEB 产物名为 `weave-desktop_<version>_amd64.deb`，旁边的 `.sha256` 记录文件摘要。应用图标、Electron/Chromium 许可证、随包 npm 组件的第三方声明与资源清单都进入 `resources/`；仓库没有声明应用自身许可证，当前包内只包含第三方组件声明。

打包前构建脚本建立资源允许清单：`host/`、`web/`、`templates/`、`pages/`、`icons/` 与 `licenses/`，并拒绝 `.env`、`.git`、一般 `node_modules`、测试、`data/`、`logs/`、隐藏文件、source map 与构建机绝对路径；唯一例外是随包终端需要的 `host/node_modules/node-pty/`（`package.json`、`LICENSE`、`lib/` 非测试 JS 与 `build/Release/` 目标平台原生模块）。清单记录每个资源的尺寸和 SHA-256，`node-pty` 的许可证进入 `THIRD-PARTY-NOTICES.md`。Host 入口打包 workspace 包与 npm 生产依赖，保留 Node 内建模块，并处理 DAO 的 `001.sql`、`tool-file` 搜索 Worker 与 `node-pty` 原生模块三处动态路径；打包结果不依赖 `tsx`、Vite 或仓库 `node_modules` 链接。electron-builder 以仓库内已安装的 Electron 解包目录作为 `electronDist`，并关闭自动收集工作区依赖。

随包 Host 携带目标平台的 `node-pty` 运行时，`@weave/terminal` 通过运行时 `require` 从 `resources/host/node_modules/node-pty` 加载真实 PTY，终端工具栏显示正常 PTY 模式。原生模块缺失、ABI 不匹配或启动失败时才退回持久 shell 并标记“降级 shell”，这是错误恢复路径而非常规桌面形态；Web 与开发服务同样从仓库依赖加载真实 PTY。`npm ci` 需允许 `node-pty@1.1.0` 安装脚本，并在目标平台重新安装依赖以获得对应原生模块。DEB/NSIS 的元数据、摘要和大小随资源清单与原生模块变化，发布记录以实际构建产物为准。

## 安全边界

- 窗口启用 `contextIsolation`、`sandbox`，禁用 `nodeIntegration`、`nodeIntegrationInWorker`、`nodeIntegrationInSubFrames`、`webviewTag` 与不安全内容；拒绝新窗口、`will-attach-webview`、非受信页面导航与重定向。业务页面来源限定为 `weave-app://app/` 的根入口，本地回退页面限定为随包 `pages/` 目录。
- 固定来源只从随包资源清单读取静态文件；API 路径、方法、请求体类型与转发头均按允许列表处理，上游重定向与页面传入的 Cookie、授权头、代理头不会改变目标。
- 会话默认拒绝权限请求、权限检查与设备权限；下载同时限制下载地址与发起方来源为固定应用页面，进度/结果只发给发起窗口；Host 会话 Cookie 只保存在主进程内存，页面只读取 CSRF。
- 预加载只暴露 `windowState`、`setTheme`、`windowAction`、`showWelcome`、`activateProject`、`chooseDirectory`、`revealItem`、`requestQuit`、`onWindowState`、`onCommand`、`respond`、`closeProjectWindow`、`newProject`、`openProjectDialog`、`cancelOpenProject`、`appInfo`、`copyDiagnosticId`、`openExternal`、`editAction`、`resetZoom` 与故障页内部动作 `faultAction`。主进程核对调用窗口已登记、来自顶层框架和受信任 URL，并逐项校验枚举、长度、请求 ID 与响应形状；未知参数返回稳定错误码，不把原始 IPC 通道交给页面。桌面凭证、Host 会话 Cookie 与内部请求头不进入预加载或页面。
- 原生目录只返回用户选择或取消；定位请求先确认当前窗口登记工程，再由 Host 只读解析真实路径，主进程复核清单身份、目录包含关系与文件存在后才交给系统文件管理器；虚拟交付项与越界路径拒绝。外部链接只接受用户主动触发且经校验的 HTTP(S) 地址，由系统浏览器打开，不携带应用会话。
- 主进程只向 Host 传递白名单系统环境（路径、用户、区域、临时目录等），不传递 `WEAVE_*`、`PORT`、`NODE_OPTIONS` 与供应商密钥；Host 不读取 `.env`、命令行或环境变量中的配置，启动失败只输出稳定错误码、阶段与诊断编号。
- 日志为 JSON 行，按 5 MiB 文件轮转并保留 5 份，脱敏 `init`、凭证、Cookie、Bearer 与供应商密钥样式的文本；代理与协议不记录请求头、Cookie、CSRF、查询串或请求正文，故障页不依赖 Host，日志写入失败时仍显示诊断编号。
- 工程目录的跨端写入互斥仍由 [@weave/projects](../../packages/projects/README.md) 的工程锁与 [Core](../../packages/core/README.md) 的运行引用负责；桌面私有目录与 Web 数据目录互不导入。

## 后台任务、托盘与退出

关闭窗口按托盘可用性处理。Linux 托盘只有同时满足用户会话总线的 `StatusNotifierWatcher` 已登记宿主、且 `RegisteredStatusNotifierItems` 中有一项属于当前进程 PID 才算可用；`busctl` 缺失、无会话总线、查询超时、字段缺失或归属不符一律视为不可用。启动时在总时限内等待指示器登记，最终失败或创建失败会销毁托盘对象并退化为最小化。有托盘时标题栏关闭、`Alt+F4` 或系统关闭只隐藏窗口，不销毁页面、不重载草稿；无托盘时最小化到任务栏。托盘菜单提供“打开织序”、按工程选择窗口、“显示欢迎页”和“退出织序”，单击与双击恢复最近聚焦窗口；菜单按最近聚焦顺序列出工程窗口。隐藏期间主进程定期复查托盘，托盘宿主消失时销毁托盘对象并恢复一个最近隐藏窗口到任务栏，之后按无托盘处理。托盘工具提示与菜单在收到审批通知意图时显示待处理数量；系统拒绝通知时仍更新该数量。

Host 在业务状态提交后发出通知意图，主进程按工程、运行、类型及交互 ID 或终态序号去重。审批只在首次进入待处理时通知，根运行完成或失败以提交后的终态事件序号标识；父子图只按根运行终态通知。历史恢复、回放与重连不补发已存在的待审批、已完成或失败事件；用户正聚焦对应运行时不发系统通知，只保留页内提示。系统通知不可用、被拒绝或发送失败时回落到待处理数量，托盘与欢迎页仍可看到待处理任务。系统通知只使用固定文案与安全工程名，不含命令正文、密钥、完整路径或模型输出；点击只打开对应工程窗口并定位运行或待办，目标无法打开时回到欢迎页，不会执行审批，已处理目标打开当前快照。

所有正常退出入口（菜单、托盘、标题栏 `Ctrl+Q`、桥接 `requestQuit`、`before-quit`）汇入同一退出协调器，重复请求合并为同一流程。进入退出准备后通过 `beforeOpenWindow` 阻止新的工程/欢迎窗口，并在代理入口拒绝新的运行请求（`503 HOST_STOPPING`），尚不终止运行。流程先查询所有工程窗口（含隐藏窗口）的未保存标签，选择全部保存、放弃修改或取消；保存失败或版本冲突时定位首个失败项并取消，不冻结也不放弃其他草稿；放弃动作推迟到最终确认。随后读取 Host 真实退出摘要：查询超时、失败或未知不当作零任务，提示“无法确定运行状态”；有风险时列出涉及工程、运行数、重叠计数与中断后果并默认取消，取消不改变运行状态。`prepareStop` 冻结新写入后再次查询，发现新增运行或既有运行待审批/待办/后台进程增加时重新询问，取消则发送 `resume`。最终确认后执行推迟的放弃动作并发送 `stop`，等待 Host 完成一次 `Service.close`；15 秒未完成时显示当前等待阶段和“继续等待/强制退出”，强制退出前再次提示检查点、外部进程与未保存内容的风险并默认取消，只有明确确认后才终止仍在收尾的 Host。Host 停止并回报后才销毁托盘、解除关闭拦截并调用 `app.quit()`；Host 不可用或已处于故障态时退出按已知空闲走完，不启动新 Host。

Host 意外退出时所有已加载窗口保留页面与内存草稿，Host 故障经恢复协调器合并为一次提示，确认旧进程退出后重试会建立新世代并重新取得会话；单个渲染器崩溃只对该窗口显示重新加载或关闭提示，Host 与其他窗口继续，重新加载可能丢失内存中未保存的修改。主进程失联时 Host 自行停止监听与收尾，新实例先确认数据目录和单实例权；工程被占用或移动只进入待处理列表，其他工程继续。恢复分类、合并与强制退出风险文案由 `recovery.ts`/`quit.ts` 提供，主进程负责原生对话框与窗口路由。

托盘、通知、退出与恢复模块与主进程接线位于 `src/main/` 的 `tray*.ts`、`notifications*.ts`、`quit.ts`、`recovery.ts`、`lifecycle.ts` 与 `main.ts`；窗口关闭拦截、窗口列表/聚焦、工程窗口门禁、运行路由、草稿 RPC 由 `windows.ts`、`draft-coordinator.ts`、`bridge.ts` 与客户端提供。真实桌面会话中的托盘宿主、系统通知呈现、强制退出等待与各桌面环境组合仍以实机验收为准，取舍与未验证项见[后台生命周期决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-background-lifecycle.md)。

## 当前接入点

| 任务 | 接入位置 |
| --- | --- |
| T04 工程互斥 | Host 经 Server 工厂使用 Core/Projects 的恢复与锁校验；页面通过 `ProjectLeaseKeeper` 持有并续约编辑引用，打开结果返回 `leaseId`，欢迎页临时引用在激活后回收。 |
| T05 多窗口 | `src/main/window-table.ts`、`windows.ts`、`window-route.ts`、`draft-coordinator.ts` 与 `packages/client/src/projects/navigation.ts`、`ProjectApp.tsx`、`Welcome.tsx`、`ProjectShell.tsx` 实现欢迎页/工程窗口分工、Host 核验、别名与并发去重、路由约束、关闭工程语义与草稿 RPC。 |
| T06 桌面交互 | `packages/client/src/desktop/` 的标题栏、菜单与快捷键适配，`src/main/` 的 `bridge.ts`、`integrations.ts`、`reveal.ts`、`security.ts`、`window-geometry.ts` 与 `packages/http/src/project-http.ts` 的只读定位查询共同实现；页面标题条脚本位于 `pages/chrome.js`。 |
| T07 后台与退出 | `src/main/` 的 `tray.ts`、`tray-electron.ts`、`notifications.ts`、`notifications-electron.ts`、`quit.ts`、`recovery.ts`、`lifecycle.ts` 与 `main.ts` 接入托盘、关闭隐藏/最小化、通知去重与点击路由、统一退出、Host 故障合并与渲染器崩溃重启；窗口关闭拦截、最近窗口、新窗口门禁、运行路由与草稿协调由 `windows.ts`/`draft-coordinator.ts` 提供。行为、边界与验证见[后台任务、托盘与退出](#后台任务托盘与退出)和[后台生命周期决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-background-lifecycle.md)。 |

欢迎页与工程工作台均运行在固定来源下，多窗口、标题栏与原生交互由当前实现提供。桌面通信的取舍、放弃的方案与验证边界见[桌面通信决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-transport-bridge.md)，多窗口与导航见[桌面窗口模型](../../.agents/notes/implemented/feature/2026-12-19-desktop-window-model-and-navigation.md)，标题栏与原生交互见[桌面标题栏决策](../../.agents/notes/implemented/feature/2026-12-19-desktop-titlebar-and-native-interactions.md)，后台生命周期见[桌面后台与生命周期](../../.agents/notes/implemented/architecture/2026-12-19-desktop-background-lifecycle.md)。
