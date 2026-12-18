# @weave/desktop

织序 Weave 的 Linux 桌面外壳与随包 Host。本包负责单实例、XDG 应用目录、窗口与故障页、Host 子进程生命周期、固定来源协议与通信代理，以及主进程、预加载脚本和 Host 的构建与 DEB 打包。工程窗口的多窗口管理、自定义标题栏与托盘通知不在当前范围内。公共工作台见 [@weave/client](../../packages/client/README.md)，Web 服务入口见 [@weave/server](../../apps/server/README.md)，进程与包边界见[架构说明](../../docs/development/architecture.md#7-桌面应用与-host-边界)。

## 进程与启动

主进程在创建窗口和启动 Host 前取得 Electron 单实例锁。第二实例向主实例发送激活意图后退出；主实例恢复最近聚焦的有效窗口，没有窗口时创建欢迎页。主进程不读取 Web 的 `.env`、数据库、最近工程或供应商密钥。

XDG 四个根只接受绝对路径，未设置、空值或相对路径回退为 `~/.config/weave`、`~/.local/share/weave`、`~/.local/state/weave` 与 `~/.cache/weave`。`desktop.json` 与桌面偏好位于配置目录，`workflows.sqlite`、`recent.json`、`credentials.json` 与持久 Chromium 配置位于数据目录 `electron/`，日志与任务工作树位于状态目录，可丢弃缓存位于缓存目录的 `electron/`。应用私有目录按 0700 创建，权限过宽的已有目录会尝试修复并记录；损坏的 `desktop.json` 保留原件并显示故障页，在重新读取成功前拒绝覆盖。Host 通过配置消息收到这些绝对路径，不使用工作目录或环境变量推导位置。

冷启动顺序如下：

1. 创建只依赖随包本地资源的加载窗口，并在默认持久会话中注册固定来源 `weave-app://app/` 的协议处理器。
2. 主进程生成本次启动代号 generation 与 32 字节随机凭证，以 Electron Node 模式启动 Host（`ELECTRON_RUN_AS_NODE=1`）。凭证只经私有 IPC 的 `init` 下发，不进入命令行、环境变量、URL 或日志。
3. Host 发送 `hello`，校验协议版本与世代后接收一次 `init`，校验模板、数据库与目录权限，调用 `@weave/server/factory` 以 `auth: 'bridge'` 和 `init` 凭证完成 Service 装配和恢复，监听 `127.0.0.1` 的系统分配端口，再用凭证访问 `/api/v1/session` 与 `/api/v1/projects/recovery` 生成恢复摘要，最后报告 `ready`（端口与恢复摘要）。
4. 主进程校验代号、端口、子进程 PID 与请求编号，用凭证验证会话可用性并把该代 Host 绑定为代理目标，然后加载 `weave-app://app/`。

启动等待 30 秒，失败或超时显示本地故障页，给出阶段、稳定错误码、诊断编号、日志目录，以及重试、打开日志目录、退出三个动作。重试会先通过 `prepareStop`/`stop` 或强制终止确认旧 Host 已退出，再建立新世代。Host 在父进程断连、收到 `SIGTERM`/`SIGINT` 或正常 `stop` 时关闭监听并退出。`window-all-closed` 在当前骨架中直接进入统一退出流程；T07 会把它改为托盘隐藏与最小化路径。

控制消息定义、解析校验和状态机位于 `src/shared/control.ts`。协议版本为 `1`，状态依次为 `starting`、`ready`、`preparing`、`stopping`、`stopped`，异常退出或协议错误进入 `fault`。`inspectQuit` 与 `prepareStop` 已提供消息骨架，但计数当前返回 `null`/`known: false`，由 T07 接入 Core 的退出摘要。Host 以 `bridge` 鉴权启动；`bridge` 在来源检查、JSON 解析与 session 之前校验内部凭证头，普通 Web 模式不注册该分支，也不接受该头替代会话或 CSRF。主进程与 Host 的内部就绪检查通过凭证访问 API，不再建立普通本机 Web 会话。

## 通信与代理

### 固定来源与静态资源

主进程把 `weave-app://app/` 注册为标准、安全、支持 fetch 与流式响应的协议，并只在应用默认持久会话中处理固定主机 `app`。页面不能通过其他主机、协议、用户信息或端口进入该处理器；加载页与故障页继续从本地 `pages/` 读取，不依赖协议或 Host。

静态请求只在本包 Web 资源清单登记的范围内读取 `resources/web/` 文件。路径中的点段、百分号编码、反斜杠、空段、控制字符、未知主机与未登记资源一律拒绝；缺失脚本或样式返回 `404` 文本，不回退为 `index.html`。HTML 响应附带内容安全策略，脚本、样式、字体与 API 连接限定为 `self`，并保留 React 内联样式所需的 `style-src 'unsafe-inline'`。`pages/index.html` 只作为无协议入口时的本地骨架占位保留。

### API 代理与会话

只有 `/api/v1/` 下的合法路径交给当前 Host 代理。代理固定连接已验证的回环地址与端口，只转发 `GET`、`HEAD`、`POST`、`PUT`、`DELETE`，保留原始查询参数；请求体只接受 `application/json`，上限 4 MB。页面传入的 `Cookie`、`Authorization`、代理头、逐跳头与 `Sec-Fetch-*` 不转发；代理按允许列表补充 `X-Weave-CSRF`、`Idempotency-Key` 与 `Last-Event-ID`，依据实际 Host 地址构造 `Host` 与 `Origin`，再添加内部凭证头。上游重定向不自动跟随，任何 `3xx` 都转为 `502` 的 `HOST_REDIRECT_BLOCKED`，不向页面返回 `Location`。

主进程在私有内存中保存该代 Host 的 `weave_session` 与 CSRF。页面 `GET /api/v1/session` 只得到 `{"csrf"}`；后续请求由代理补上会话 Cookie。上游 `Set-Cookie`、内部头、逐跳头与可触发新导航的响应头会被过滤，状态码、业务错误体、内容类型、`Content-Disposition` 与长度保持不变。上游以 `SESSION_REQUIRED` 拒绝时，代理清除已存会话，下一次 `GET /api/v1/session` 用凭证重新建立；页面通用 Cookie 存储始终不出现内部会话。

Host 停止、重启、换代或意外退出时，该代代理立即清空会话并中止所有在途请求与事件流；旧代请求返回 `503` 与 `{"code":"HOST_UNAVAILABLE"}`。代理不可达、会话建立失败或上游连接断开时同样返回该错误，页面可据此停止新写入并显示恢复入口。运行中的 Host 意外退出时，主进程保留已加载的业务页面与内存草稿，只回收代理并显示“重试/退出”提示；重试会在旧进程退出后建立新世代、重新取得会话并继续使用原页面。统一恢复提示、退出复核与托盘行为由 T07 接入。

### 流式事件与下载

SSE 响应保持 `text/event-stream`、原事件边界与增量到达，不先聚合正文；`after` 查询与 `Last-Event-ID` 原样透传，事件顺序、缺口处理、`snapshot.required` 与重连语义仍由既有客户端和 `stream.ts` 维护。页面读取端取消、窗口关闭或切换运行会取消代理响应流并中止上游连接；向上游的背压通过 Web 流传递，不新增轮询通道。

下载响应同样流式透传，保留状态码、`Content-Type`、`Content-Disposition`、长度与内容。页面创建的 Blob 下载继续可用；下载策略只接受 `weave-app://app/` 与该来源创建的 `blob:` URL，外部 URL 与 `data:` URL 不进入下载流程，也不会被当作外部导航。保存位置、保存对话框与取消后的临时文件清理由 Electron 默认下载流程处理。

## 目录布局

| 位置 | 内容 |
| --- | --- |
| `src/main/` | 单实例、XDG 路径与 `desktop.json`、窗口表与窗口管理、故障页、受限桥接、Host 进程与握手、固定来源协议与静态清单（`app-protocol.ts`）、会话与 API 代理（`host-proxy.ts`）、路径规则（`transport-path.ts`）、来源与下载策略、日志、启动收尾 |
| `src/preload/` | `contextBridge` 暴露的限量 `window.weave` 方法，不暴露 `ipcRenderer`、Node 或通用 IPC |
| `src/host/` | 独立 Host 入口，读取私有 IPC 的 `init`、装配 Server 工厂、报告 hello/ready/fatal、处理停止与父进程断连 |
| `src/shared/` | 桥接类型、控制协议与状态机、脱敏轮转日志、Host 本机就绪探测 |
| `pages/` | 加载页与故障页（本地回退，无内联脚本，声明 CSP）、骨架占位页及故障页脚本与样式 |
| `assets/` | 多尺寸应用图标与平台图标源 |
| `electron-builder.yml` | 仅 linux deb x64 的打包配置、应用标识、应用目录与资源允许清单 |
| `scripts/` | 资源构建、解包与 DEB 打包、开发启动、P0-A 运行时探针 |
| `tests/` | XDG/配置、协议、日志、窗口表、桥接参数、Host 真实子进程握手与 bridge 鉴权、固定来源静态规则、会话/CSRF/SSE/下载代理、Host 换代、故障页、构建清单、DEB 元数据与 Electron 窗口集成 |

根命令 `npm run desktop:build` 生成 `apps/desktop/.desktop-build`：主进程与预加载为 CJS，Host 与工具 Worker 为 ESM，另含 `001.sql`、Web 构建产物、模板、页面、图标、许可证与资源清单 `resources/manifest.json`。`electron-builder` 以该暂存目录为应用目录，输出到独立的 `release/desktop`；根 `dist` 只承担 Web 构建。

## 命令

| 命令 | 行为 |
| --- | --- |
| `npm run desktop:build` | 运行根类型检查与 Web 构建，再把主进程、预加载、Host、Worker 与允许清单内的资源打包到 `apps/desktop/.desktop-build` |
| `npm run desktop:dev` | 构建后以 `.desktop-dev` 下隔离的 XDG 根启动开发实例，设置 `WEAVE_DESKTOP_DEV=1` 使用独立桌面标识，不读取正式用户数据 |
| `npm run desktop:pack` | 重新构建并用 electron-builder 生成 `release/desktop/linux-unpacked`，供无源码与自动化验证 |
| `npm run desktop:deb` | 重新构建、校验资源清单、生成唯一 linux amd64 DEB 与 `.sha256`，并用 `dpkg-deb` 检查包元数据与清单 |
| `npm run desktop:p0a` | 在 `linux-unpacked` 的真实可执行程序上以 Node 模式核对运行时版本、SQLite 建表/事务/重开、模板读取，并通过私有 IPC 启动与重启 Host |
| `npm run test:desktop` | 运行 `apps/desktop/tests/*.test.ts`；依赖构建产物或 DEB 的用例在对应产物缺失时跳过 |

`desktop:dev` 支持可选环境变量 `WEAVE_DESKTOP_NO_SANDBOX=1`，仅在开发机无法使用 Electron SUID 沙箱辅助程序时为进程追加 `--no-sandbox`；它不改变发布包的窗口安全配置。构建脚本可从任意当前目录调用，命令内部使用仓库根路径。构建清单测试需要先执行 `desktop:build`，DEB 元数据测试需要先执行 `desktop:deb`，窗口冒烟需要构建产物与可用显示会话，缺少条件时对应测试跳过并给出原因。持续集成需要 `dpkg-deb` 才能执行 DEB 元数据断言。

## 打包与标识

应用显示名固定为“织序 Weave”，包名与可执行文件名为 `weave-desktop`，反向域名标识为 `com.weave.app`。打包配置与暂存的 `package.json` 同时写入 `desktopName: com.weave.app`，并启用 `linux.syncDesktopName`，使窗口的 Electron app_id/WM_CLASS、桌面条目 `StartupWMClass` 与安装的 `/usr/share/applications/com.weave.app.desktop` 一致。DEB 产物名为 `weave-desktop_<version>_amd64.deb`，旁边的 `.sha256` 记录文件摘要。应用图标、Electron/Chromium 许可证、随包 npm 组件的第三方声明与资源清单都进入 `resources/`；仓库没有声明应用自身许可证，当前包内只包含第三方组件声明。

打包前构建脚本建立资源允许清单：`host/`、`web/`、`templates/`、`pages/`、`icons/` 与 `licenses/`，并拒绝 `.env`、`.git`、`node_modules`、测试、`data/`、`logs/`、隐藏文件、source map 与构建机绝对路径。清单记录每个资源的尺寸和 SHA-256。Host 入口打包 workspace 包与 npm 生产依赖，保留 Node 内建模块，并处理 DAO 的 `001.sql` 与 `tool-file` 搜索 Worker 两处动态路径；打包结果不依赖 `tsx`、Vite 或仓库 `node_modules` 链接。electron-builder 以仓库内已安装的 Electron 解包目录作为 `electronDist`，并关闭自动收集工作区依赖。

## 安全边界

- 窗口启用 `contextIsolation`、`sandbox`，禁用 `nodeIntegration`、`nodeIntegrationInWorker`、`nodeIntegrationInSubFrames`、`webviewTag` 与不安全内容；拒绝新窗口、`will-attach-webview`、非受信页面导航与重定向。业务页面来源限定为 `weave-app://app/` 的根入口，本地回退页面限定为随包 `pages/` 目录。
- 固定来源只从随包资源清单读取静态文件；API 路径、方法、请求体类型与转发头均按允许列表处理，上游重定向与页面传入的 Cookie、授权头、代理头不会改变目标。
- 会话默认拒绝权限请求、权限检查与设备权限；下载来源限于固定应用协议和该来源的 Blob；Host 会话 Cookie 只保存在主进程内存，页面只读取 CSRF。
- 预加载只暴露 `windowState`、`windowAction`、`showWelcome`、`activateProject`、`chooseDirectory`、`revealItem`、`requestQuit`、`onWindowState`、`onCommand` 与故障页内部动作 `faultAction`。主进程核对调用窗口已登记、来自顶层框架和受信任 URL，并逐项校验枚举与长度；未知参数返回稳定错误码，不把原始 IPC 通道交给页面。桌面凭证、Host 会话 Cookie 与内部请求头不进入预加载或页面。
- 主进程只向 Host 传递白名单系统环境（路径、用户、区域、临时目录等），不传递 `WEAVE_*`、`PORT`、`NODE_OPTIONS` 与供应商密钥；Host 不读取 `.env`、命令行或环境变量中的配置，启动失败只输出稳定错误码、阶段与诊断编号。
- 日志为 JSON 行，按 5 MiB 文件轮转并保留 5 份，脱敏 `init`、凭证、Cookie、Bearer 与供应商密钥样式的文本；代理与协议不记录请求头、Cookie、CSRF、查询串或请求正文，故障页不依赖 Host，日志写入失败时仍显示诊断编号。
- 工程目录的跨端写入互斥仍由 [@weave/projects](../../packages/projects/README.md) 的工程锁与 [Core](../../packages/core/README.md) 的运行引用负责；XDG 目录与 Web 数据目录互不导入。

## 当前接入点

| 任务 | 接入位置 |
| --- | --- |
| T04 工程互斥 | Host 已通过 Server 工厂使用 Core/Projects 的恢复与锁校验；窗口编辑引用、打开结果中的租约句柄与「工程正在使用中」提示在 T05 接入窗口表与桥接。 |
| T05 多窗口 | `src/main/window-table.ts`、`WindowManager` 与 `activateProject` 已保留工程窗口记录和去重查询；欢迎页已从固定来源加载，工程窗口创建、路由与去重、Host 打开校验、临时引用回收、关闭工程语义在此接入。 |
| T06 桌面交互 | `src/main/integrations.ts` 已注册固定来源协议；标题栏、菜单、快捷键、原生目录对话框校验、文件定位、主题同步与 `revealItem` 的真实路径解析在此接入。`chooseDirectory` 已调用原生目录选择器，`revealItem` 当前只允许打开日志目录。 |
| T07 后台与退出 | `inspectQuit`/`prepareStop` 计数与冻结写入、托盘检测与隐藏恢复、通知去重、统一退出确认与 Host 意外退出的统一恢复流程在此接入。当前运行中 Host 意外退出会保留业务页面并提供最小重试/退出提示；`prepareStop` 只切换状态并发放令牌，不冻结业务写入。 |

欢迎页已按固定来源加载；工程工作台路由与多窗口尚未接入。桌面通信的取舍、放弃的方案与验证边界见[桌面通信决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-transport-bridge.md)。
