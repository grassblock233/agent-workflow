# Agent Note: 桌面 Host 复用 Electron Node 模式与平台私有目录

Status: implemented

## Problem

桌面版需要与 Web 共用 Core、HTTP 与工程格式，但不能要求用户安装 Node，也不能读取 Web 的 `.env`、数据库、本机状态或供应商密钥。Host 必须在独立进程中完成 Service 初始化与恢复后才开放 API；主进程需要单实例、窗口、故障页和可靠的退出流程。Electron 运行时是否提供满足仓库要求的 Node 与 `node:sqlite`、模板在安装后的真实路径，以及 Host 与主进程各自的权限边界，决定桌面端能否直接复用 [Server 工厂](2026-12-19-server-factory.md) 而不是另起一套服务。把 Host 放进主进程会让服务崩溃带走窗口；连接现有 Web 服务又会引入外部启动依赖和配置混用。

## Decision

- 桌面 Host 以 Electron 的 Node 模式运行（`ELECTRON_RUN_AS_NODE=1`），入口不导入 Electron API，也可由普通 Node 启动。当前锁定的 Electron 45.8.2 在 Node 模式下报告 Node 24.24.0 与 `node:sqlite` 3.54.1，满足仓库 `engines` 的 Node >=22.13；解包应用中的 [P0-A 探针](../../../../apps/desktop/scripts/p0a.mjs) 核对运行时版本、SQLite 建表/事务/关闭重开与随包模板读取，并通过私有 IPC 启动和重启 Host。
- 主进程生成启动代号 generation 与 32 字节随机凭证，以命令行参数传入代号、以私有 IPC 的 `init` 传入绝对路径与凭证。Host 校验模板、数据库与私有目录权限后调用 `@weave/server/factory`，显式提供 templates、database、stateDir、worktrees、默认模型、并发限制与日志回调，监听 `127.0.0.1:0`；不读取 dotenv、命令行或供应商环境变量。默认模型描述在首次建库时写入，凭据为空。
- `src/shared/control.ts` 定义协议版本 `1`、消息解析与状态机。主进程与 Host 校验协议、generation、requestId 与子进程 PID；Host 报告 hello/ready/fatal，主进程验证 ready 的回环地址、端口与恢复摘要。状态为 `starting`、`ready`、`preparing`、`stopping`、`stopped`，启动失败、协议错误或异常退出进入 `fault`。启动等待默认 30 秒；重试先等待旧进程退出再启动新世代；父进程断连或收到停止信号时 Host 关闭监听并退出。
- Windows 配置使用 `%APPDATA%\weave`，数据、状态和缓存使用 `%LOCALAPPDATA%\weave` 下的 `data`、`state`、`cache`。主进程与 Host 依赖用户目录继承的 ACL 和实际读写检查，避免用 Windows 上不能表达 ACL 的 POSIX 模式位判断访问权限。开发实例继续使用脚本指定的隔离目录，探针在临时用户根下执行。
- Linux XDG 四根只接受绝对路径；未设置、空值或相对路径逐项回退到 `~/.config/weave`、`~/.local/share/weave`、`~/.local/state/weave` 与 `~/.cache/weave`。Linux 私有目录按 0700 创建，已有目录权限过宽时修复并记录。`desktop.json` 损坏时保留原件并进入故障页，在重新读取成功前拒绝保存覆盖。`workflows.sqlite`、`recent.json` 与 `credentials.json` 位于数据目录，日志与任务工作树位于状态目录，持久 Chromium 配置在数据目录 `electron/`，可重建缓存放在缓存目录的 `electron/`。工程目录的跨端互斥仍由[工程目录模型](2026-12-17-project-directory-model.md)和[工程锁协议](2026-12-19-project-lease-protocol.md)维护，XDG 数据不参与工程锁。
- Host 只继承白名单系统环境，供应商密钥、`WEAVE_*`、`PORT`、`NODE_OPTIONS` 与 Electron 开发变量不会进入子进程。Host 在工厂中以 `auth: 'bridge'` 和主进程经私有 IPC 下发的凭证启动；主进程与 Host 的内部就绪探测通过凭证访问 `/api/v1/session` 与 `/api/v1/projects/recovery`。桥接凭证校验、固定来源、会话代理与请求转发见[桌面通信决策](2026-12-19-desktop-transport-bridge.md)；[HTTP 与 SSE 包](2026-12-18-http-and-sse-package.md)的来源、会话和 CSRF 规则在普通 Web 模式保持不变。
- 主进程与 Host 分别写入 JSON 行日志，按 5 MiB 文件轮转并保留 5 份。日志脱敏 `init`、凭证、Cookie、Bearer、会话 Cookie 与供应商密钥样式文本，不记录 init 消息或请求正文；写入失败不抛出，故障页仍显示独立生成的诊断编号。故障页与加载页从随包本地文件加载，不依赖 Host；业务页面由[桌面通信](2026-12-19-desktop-transport-bridge.md)的固定来源协议提供。
- 主进程与预加载、Host 的独立构建资源与平台安装包见[桌面构建与打包](../process/2026-12-19-desktop-build-and-deb.md)；本决策只覆盖运行时进程、平台私有目录与鉴权边界。

## Alternatives considered

- **连接或启动现有 Web 服务。** 复用 Web 入口无需新的 Host，但桌面必须依赖另一个进程或端口，且会混入 Web 的 `.env`、数据库、授权和供应商密钥；这与桌面独立配置、独立启动和全新数据目录的产品范围冲突。
- **在 Electron 主进程内创建 Service。** 少一个进程与一套控制协议，但服务初始化失败、运行崩溃或升级会直接影响窗口，也无法按设计在重试前确认旧进程退出和独立报告启动故障。
- **随包携带独立 Node 运行时。** 不依赖 Electron Node 模式，但增加体积、许可证与升级成本；当前 Electron 锁定版本的 Node 模式和 `node:sqlite` 已满足运行时探针，因此保留 Electron 随包运行时。
- **让 Host 继承父进程环境并读取 `.env`。** 可以少写显式配置，但会继承 Web 的 `WEAVE_*`、`PORT` 与供应商密钥，破坏桌面独立配置和“不读取环境变量”的边界。

## Consequences

- 收益：桌面与 Web 共用 Server 工厂、Core、模板与工程格式；主进程与 Host 分别处理窗口和服务生命周期，Host 可独立重启并在故障页重试；XDG 数据与 Web 分开；Host 不依赖系统 Node 或仓库依赖链接。
- 代价与边界：Host 运行时与 Electron 版本耦合，升级 Electron 后需要重新执行 [P0-A 探针](../../../../apps/desktop/scripts/p0a.mjs)；Host 只提供本机 API，固定来源、会话代理、SSE 与下载由[桌面通信](2026-12-19-desktop-transport-bridge.md)负责；`inspectQuit` 与 `prepareStop` 现在经 Server 工厂读取 Core 的真实退出摘要、冻结新写入并订阅通知意图，未知状态保持 `null`/`known: false`，见[后台任务与异常恢复决策](2026-12-19-desktop-background-lifecycle.md)；XDG 解析与私有权限修复只在主进程做，Host 对收到的路径再次校验但不回退。

## Testing

[桌面路径与配置测试](../../../../apps/desktop/tests/paths.test.ts)覆盖默认/绝对/相对/空值 XDG、私有权限、损坏配置保留与保存拒绝；[控制协议测试](../../../../apps/desktop/tests/control.test.ts)覆盖版本、generation、requestId、地址、凭证、限制、状态机、真实退出摘要与通知消息；[Host 测试](../../../../apps/desktop/tests/host.test.ts)以真实子进程覆盖握手、恢复摘要、真实退出摘要与写入冻结、准备退出/恢复、超时、意外退出、父进程断连、启动失败、重复 init 与 `bridge` 凭证访问；[日志测试](../../../../apps/desktop/tests/log.test.ts)覆盖脱敏与轮转；[故障页测试](../../../../apps/desktop/tests/fault-page.test.ts)覆盖诊断信息与动作；[Electron 窗口测试](../../../../apps/desktop/tests/electron-app.test.ts)在显示会话可用时检查桥接受限、单实例激活、退出收尾与桌面通信流程，通信细节见[桌面通信决策](2026-12-19-desktop-transport-bridge.md)。后台任务、通知、托盘与统一退出的契约与验证见[后台任务与异常恢复决策](2026-12-19-desktop-background-lifecycle.md)。
