# @weave/desktop

织序 Weave 的 Linux 桌面外壳与随包 Host。本包负责单实例、XDG 应用目录、窗口与故障页、Host 子进程生命周期，以及主进程、预加载脚本和 Host 的构建与 DEB 打包。工作台业务页面、桌面通信代理、多窗口工程管理、自定义标题栏与托盘通知不在当前范围内。公共工作台见 [@weave/client](../../packages/client/README.md)，Web 服务入口见 [@weave/server](../../apps/server/README.md)，进程与包边界见[架构说明](../../docs/development/architecture.md#7-桌面应用与-host-边界)。

## 进程与启动

主进程在创建窗口和启动 Host 前取得 Electron 单实例锁。第二实例向主实例发送激活意图后退出；主实例恢复最近聚焦的有效窗口，没有窗口时创建欢迎页。主进程不读取 Web 的 `.env`、数据库、最近工程或供应商密钥。

XDG 四个根只接受绝对路径，未设置、空值或相对路径回退为 `~/.config/weave`、`~/.local/share/weave`、`~/.local/state/weave` 与 `~/.cache/weave`。`desktop.json` 与桌面偏好位于配置目录，`workflows.sqlite`、`recent.json`、`credentials.json` 与持久 Chromium 配置位于数据目录 `electron/`，日志与任务工作树位于状态目录，可丢弃缓存位于缓存目录的 `electron/`。应用私有目录按 0700 创建，权限过宽的已有目录会尝试修复并记录；损坏的 `desktop.json` 保留原件并显示故障页，在重新读取成功前拒绝覆盖。Host 通过配置消息收到这些绝对路径，不使用工作目录或环境变量推导位置。

冷启动顺序如下：

1. 创建只依赖随包本地资源的加载窗口。
2. 主进程生成本次启动代号 generation 与 32 字节随机凭证，以 Electron Node 模式启动 Host（`ELECTRON_RUN_AS_NODE=1`）。
3. Host 发送 `hello`，校验协议版本与世代后接收一次 `init`，校验模板、数据库与目录权限，调用 `@weave/server/factory` 完成 Service 装配和恢复，监听 `127.0.0.1` 的系统分配端口，再报告 `ready`（端口与恢复摘要）。
4. 主进程校验代号、端口、子进程 PID 与请求编号，再用现有 Web 会话确认回环 API 可用，然后加载随包骨架页。

启动等待 30 秒，失败或超时显示本地故障页，给出阶段、稳定错误码、诊断编号、日志目录，以及重试、打开日志目录、退出三个动作。重试会先通过 `prepareStop`/`stop` 或强制终止确认旧 Host 已退出，再建立新世代。Host 在父进程断连、收到 `SIGTERM`/`SIGINT` 或正常 `stop` 时关闭监听并退出。`window-all-closed` 在当前骨架中直接进入统一退出流程；T07 会把它改为托盘隐藏与最小化路径。

控制消息定义、解析校验和状态机位于 `src/shared/control.ts`。协议版本为 `1`，状态依次为 `starting`、`ready`、`preparing`、`stopping`、`stopped`，异常退出或协议错误进入 `fault`。`inspectQuit` 与 `prepareStop` 已提供消息骨架，但计数当前返回 `null`/`known: false`，由 T07 接入 Core 的退出摘要；`auth` 当前为 `web`，桌面凭证校验、会话代理与来源固定由 T03 接入。

## 目录布局

| 位置 | 内容 |
| --- | --- |
| `src/main/` | 单实例、XDG 路径与 `desktop.json`、窗口表与窗口管理、故障页、受限桥接、Host 进程与握手、日志、启动收尾 |
| `src/preload/` | `contextBridge` 暴露的限量 `window.weave` 方法，不暴露 `ipcRenderer`、Node 或通用 IPC |
| `src/host/` | 独立 Host 入口，读取私有 IPC 的 `init`、装配 Server 工厂、报告 hello/ready/fatal、处理停止与父进程断连 |
| `src/shared/` | 桥接类型、控制协议与状态机、脱敏轮转日志、Host 本机就绪探测 |
| `pages/` | 加载页、故障页、骨架页及故障页脚本与样式（无内联脚本，声明 CSP） |
| `assets/` | 多尺寸应用图标与平台图标源 |
| `electron-builder.yml` | 仅 linux deb x64 的打包配置、应用标识、应用目录与资源允许清单 |
| `scripts/` | 资源构建、解包与 DEB 打包、开发启动、P0-A 运行时探针 |
| `tests/` | XDG/配置、协议、日志、窗口表、桥接参数、Host 真实子进程握手、故障页、构建清单、DEB 元数据与 Electron 窗口冒烟 |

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

- 窗口启用 `contextIsolation`、`sandbox`，禁用 `nodeIntegration`、`nodeIntegrationInWorker`、`nodeIntegrationInSubFrames`、`webviewTag` 与不安全内容；拒绝新窗口和 `will-attach-webview`，阻止非本地页面导航。
- 会话默认拒绝权限请求、权限检查与设备权限；页面来源限定为随包页面目录。
- 预加载只暴露 `windowState`、`windowAction`、`showWelcome`、`activateProject`、`chooseDirectory`、`revealItem`、`requestQuit`、`onWindowState`、`onCommand` 与故障页内部动作 `faultAction`。主进程核对调用窗口已登记、来自顶层框架和受信任 URL，并逐项校验枚举与长度；未知参数返回稳定错误码，不把原始 IPC 通道交给页面。
- 主进程只向 Host 传递白名单系统环境（路径、用户、区域、临时目录等），不传递 `WEAVE_*`、`PORT`、`NODE_OPTIONS` 与供应商密钥；Host 不读取 `.env`、命令行或环境变量中的配置，启动失败只输出稳定错误码、阶段与诊断编号。
- 日志为 JSON 行，按 5 MiB 文件轮转并保留 5 份，脱敏 `init`、凭证、Cookie、Bearer 与供应商密钥样式的文本；故障页不依赖 Host，日志写入失败时仍显示诊断编号。
- 工程目录的跨端写入互斥仍由 [@weave/projects](../../packages/projects/README.md) 的工程锁与 [Core](../../packages/core/README.md) 的运行引用负责；XDG 目录与 Web 数据目录互不导入。

## 当前接入点

| 任务 | 接入位置 |
| --- | --- |
| T03 通信 | 在 `src/main/security.ts` 放行受信任的 `weave-app://app/`；在 `src/main/main.ts` 的 Host 启动配置与 `src/host/main.ts` 的 `startServer` 配置中把 `auth` 从 `web` 切换为 `bridge` 并接入桌面凭证校验；在代理层实现会话、CSRF、SSE、下载与 `HOST_UNAVAILABLE`。当前主进程与 Host 内部就绪检查通过 `shared/host-http.ts` 使用普通 Web 会话访问 `/api/v1/session` 与 `/api/v1/projects/recovery`。 |
| T04 工程互斥 | Host 已通过 Server 工厂使用 Core/Projects 的恢复与锁校验；窗口编辑引用、打开结果中的租约句柄与「工程正在使用中」提示在 T05 接入窗口表与桥接。 |
| T05 多窗口 | `src/main/window-table.ts`、`WindowManager` 与 `activateProject` 已保留工程窗口记录和去重查询；需要接入 Host 打开校验、欢迎页与工作台页面、临时引用回收、关闭工程语义与路由命令。 |
| T06 桌面交互 | `src/main/integrations.ts` 保留菜单、协议入口；标题栏、快捷键、原生目录对话框校验、文件定位、主题同步与 `revealItem` 的真实路径解析在此接入。`chooseDirectory` 已调用原生目录选择器，`revealItem` 当前只允许打开日志目录。 |
| T07 后台与退出 | `inspectQuit`/`prepareStop` 计数与冻结写入、托盘检测与隐藏恢复、通知去重、统一退出确认、Host 意外退出的统一恢复提示与重启流程在此接入。当前 `prepareStop` 只切换状态并发放令牌，不冻结业务写入。 |

完整业务页面尚未加载；`pages/index.html` 只是说明服务已就绪的骨架页。
