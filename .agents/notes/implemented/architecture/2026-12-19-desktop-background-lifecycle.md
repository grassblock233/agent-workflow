# Agent Note: 桌面后台任务、通知与统一退出

Status: implemented

## Problem

桌面版关闭窗口不等于结束应用：工作流仍在 Host 中运行，窗口隐藏后用户需要可靠的方式找回；后台等待审批、根运行完成与失败也需要在主进程统一提示。若由每个页面根据自己的 SSE 弹系统通知，窗口隐藏或重建后会漏报，重连、历史加载与回放还会重复提示。退出时若直接结束进程，未保存的工作流草稿、运行中的任务、待审批和后台进程都可能在无提示的情况下丢失；若在确认前就放弃草稿或冻结写入，用户后续取消又会造成不可逆损失。Linux 托盘还取决于桌面会话是否提供 StatusNotifierWatcher 以及本进程指示器是否登记成功，仅创建 Electron Tray 对象不能证明用户能找回窗口。

## Decision

Host、Core、HTTP 与主进程辅助模块共同承担后台任务与退出：Host 只在业务状态提交后产生通知意图，主进程负责去重、可见性判断、系统通知与点击路由；退出由可注入的统一状态机汇总入口、草稿、运行风险与 Host 停止阶段；托盘可用性按 StatusNotifier 宿主与当前进程指示器登记判定。

### Host 退出摘要与写入冻结

- Core 的 `Service.quitSummary()` 汇总全部非终态根运行，包括因工程被占用或路径失效尚未载入内存的运行。`activeRuns` 是运行总数，`pausedRuns`、`pendingApprovals`、`pendingInteractions`、`backgroundProcesses` 是与其重叠的子集，不能相加；`projects`、`runs` 给出涉及工程与逐运行计数，`revision` 在提交、删除和恢复后递增。待审批包含 `shell_approval` 与 `approval` 交互；读取失败抛出错误，由上层转成未知。用户工程终端会话不计入运行摘要，由 Host 停止时的 `Service.close()` 回收。`Service` 的 `freezeExternalWrites(frozen)` 与 `externalWritesAccepted()` 只控制新的外部写请求，不停止运行、检查点、镜像或工具进程；终端输入等非安全方法在冻结期间同样返回 `HOST_STOPPING`。
- `@weave/http` 的 `createHttp(service, { gate })` 接收 `HttpRequestGate`。会话校验后，门为关闭时非安全方法返回 `503` 与 `HOST_STOPPING`；`GET`/`HEAD` 及只读的 `POST /workflows/validate`、`POST /providers/:id/test`、`POST /projects/:id/validate`、`POST /projects/:id/prompt-preview` 继续可用。门登记有限请求令牌并单独标记 `/runs/:id/events`、`/projects/:id/capability-events` 与 `/projects/:id/terminals/:terminalId/events` 事件流长连接，使退出准备只排空已接收的有限请求；停止时事件流与终端会话由 `Service.close()` 关闭。Web 入口与未传门的调用方保持既有路由行为。
- `@weave/server/factory` 的 `ServerHandle` 暴露 `quitSummary()`、`subscribeNotices(listener)`、`freezeWrites(frozen)`、`writesFrozen()`、`prepareStop()`、`resume()`、`stop(token)` 与 `stopState()`；`ServerConfig.onNotice` 在恢复检查前注册。`prepareStop` 从 `ready` 进入 `preparing`：冻结写入，等待调用时已进入应用的有限请求完成（默认最多 2 秒），返回令牌与摘要；重复调用返回同一令牌。`stop` 校验令牌后进入 `stopping`：停止接受新连接、再次等待已接收有限请求（默认最多 5 秒）、等待一次 `Service.close()` 并进入 `stopped`；重复停止幂等，错误令牌返回 `INVALID_STOP_TOKEN`。直接 `close()` 仍用于 Web 入口与测试，和 `stop` 共享同一次最终关闭。摘要查询失败返回计数为 `null` 的未知摘要，Host 的 `inspectQuit`/`prepareStop` 据此报告 `known: false` 或空值，主进程不能当作零任务。
- Host 控制协议中，`notice` 扩展为 `projectId`、可选 `projectName`、`runId`、`kind`、`eventKey`、`interactionId` 或 `terminalSeq`、可选 `summary`/`reasonCode`；`kind` 只接受 `approval-pending`、`run-completed`、`run-failed`。`QuitSummary` 增加 `pausedRuns`、`pendingApprovals`、`backgroundProcesses`、`projects`、`runs`，旧字段 `pendingBackground` 被替换。`apps/desktop/src/host/main.ts` 用真实摘要处理 `inspectQuit`、`prepareStop` 与 `resume`，`stop` 在 `stopped` 回报前等待 Host 停止状态机完成。

### 通知意图与主进程去重

- 通知意图由 `Service.subscribeNotices` 在检查点提交后的回调中产生，并通过工厂 `onNotice`/`ServerHandle.subscribeNotices` 交给 Host；Host 以 `notice` 控制消息发给主进程。它不依赖窗口、页面 SSE 或持久化队列。审批以 `interactionId` 标识；根运行终态以提交后的 `job.seq` 作为 `terminalSeq`，完成对应 `run-completed`，失败或阻塞对应 `run-failed`；取消等用户动作不通知。父子图只按根运行终态产生通知，子图与节点检查点不产生终态通知。
- 审批只在首次进入待处理时通知；恢复或首次载入时已有的待审批会先记入已见集合，不补发；后续与它无关的检查点也不重复。恢复期间（首次 `recover()` 与 `retryRecovery` 的失败核对）抑制通知意图，历史已完成/失败运行不补发。同一运行终态只通知一次。摘要经统一脱敏器过滤并截断，不含命令正文、路径、密钥或模型输出。
- 主进程 `createNotificationCoordinator` 按工程、运行、类型及交互 ID 或终态序号去重；已终态运行之后迟到的审批视为过期历史。用户正聚焦对应运行时不发系统通知但记录已见并保留待处理数；系统通知不可用、被拒绝或发送失败时回落到待处理数量回调，供托盘与欢迎页显示。系统通知文案只使用固定模板与安全的工程名（拒绝含路径或 URL 的工程名），不含摘要正文。点击只调用路由打开对应运行或待办，目标不可打开时回退欢迎页；不会执行审批，已处理目标仍打开当前快照。待处理审批在运行终态或显式标记后清理；当前主进程只接入待处理数回调，审批被页面处理后若运行尚未终态，托盘数量可能暂时保留，运行终态或重新进入时校正。

### 托盘探测与窗口找回

- `detectTrayAvailability` 只在 Linux 上查询用户会话总线的 `org.kde.StatusNotifierWatcher`：宿主属性 `IsStatusNotifierHostRegistered` 必须为真，且 `RegisteredStatusNotifierItems` 中至少一项经 `GetConnectionUnixProcessID` 解析后属于当前进程 PID。AppIndicator 的 `@` 与 KDE 的 `/` 分隔都按服务名处理。查询超时、`busctl` 缺失、无会话总线、字段缺失或归属不符都返回不可用原因；`busctl` 子进程只继承会话总线与区域所需环境变量。检测有总时限，注入查询不返回时也会得到 `timeout`。
- `createTrayController` 在创建托盘对象后才验证；未验证通过前关闭窗口走最小化。启动时允许指示器稍后登记，在总时限内重试；最终失败或创建失败会销毁托盘对象并保持不可用。菜单提供“打开织序”“按工程选择窗口”“显示欢迎页”“退出织序”，有待处理审批时附加数量项；单击与双击恢复最近窗口。有托盘时关闭窗口只隐藏（不销毁、不重载页面），无托盘时最小化。隐藏后按间隔复查托盘可用性；托盘消失时销毁托盘对象、恢复一个最近隐藏窗口到任务栏，之后按无托盘处理。销毁控制器后不再拦截关闭或恢复隐藏窗口。
- `tray.ts` 与 `notifications.ts` 不导入 Electron；系统托盘与系统通知分别由 `tray-electron.ts`、`notifications-electron.ts` 适配，便于单元测试注入假对象。

### 统一退出与恢复分类

- `createQuitCoordinator` 汇集所有退出入口，重复调用合并为同一个进行中的 Promise；准备阶段通过 `LifecycleGate` 阻止新窗口与新的用户运行请求，最终确认后进入 `stopping` 并禁用自动恢复与再次退出入口。状态机依赖草稿提供方、Host 控制、原生对话框与强制退出，都可注入。
- 流程顺序为：查询所有窗口草稿（未知/超时不能当作无草稿）→ 列出工程与工作流并选择全部保存、放弃修改或取消 → 查询退出摘要（建议 2 秒超时；超时、失败或未知摘要提示“无法确定运行状态”并默认取消）→ 有风险时展示工程、运行数、重叠计数与中断后果并默认取消 → `prepareStop` → 再次查询摘要，发现新增运行或既有运行待审批/待办/后台进程增加时重新询问，取消则发送 `resume` → 最终确认后执行推迟的放弃动作 → 发送 `stop` 并等待 Host 收尾。保存失败或版本冲突时定位首个失败项、显示原因并取消，不冻结、不放弃其他草稿；放弃动作只在最终确认后执行，后续任何取消都不会提前清空草稿。
- 停止超过 15 秒未完成时显示等待阶段与“继续等待/强制退出”；强制退出前再次展示检查点、外部进程与未保存内容的风险并默认取消，只有明确确认后调用注入的强制退出动作；没有提供强制退出动作或调用失败时返回失败，不自动结束仍在收尾的 Host。停止失败同样不自动强制结束进程。
- 恢复分类由 `classifyRecovery`/`mergeRecoveryFaults` 给出：Host 意外退出合并为一次提示，冻结业务写入并保留所有窗口页面与草稿，确认旧进程退出后重试新世代；单个渲染器崩溃只重载对应窗口，Host 与其他窗口继续，并提示内存中未保存修改可能丢失；主进程失联后 Host 自行停止监听，新实例先确认数据目录与单实例权再启动；工程被占用或移动只进入待处理列表，不自动绕过锁或改写身份，其他工程继续。`createRecoveryCoordinator` 合并同一 Host 故障、同一窗口与同一工程的重复提示。

### 主进程集成

`apps/desktop/src/main/main.ts` 已完成接线；`integrations.ts` 中 T02 留下的托盘/通知占位实现已移除。窗口与 Host 就绪前创建的能力顺序如下：

- 托盘在 `WindowManager` 与 `DraftCoordinator` 后创建：`createDesktopTray` 使用 `resources.icon`，窗口访问器读取 `recentWindows()`/`hideWindow`/`minimizeWindow`/`focusWindow`/`showWelcome`，`requestQuit` 指向主进程统一退出入口。`setWindowLifecycleHandler` 把关闭、显示、隐藏、销毁事件映射到 `TrayController`；`setBeforeOpenWindow` 读取 `QuitCoordinator.gate.allowNewWindows()`，退出准备期间由 `WindowManager` 返回 `QUIT_IN_PROGRESS`。
- `QuitCoordinator` 直接接收 `DraftCoordinator`、Host 适配器与 `dialog.showMessageBox` 适配器；Host 适配器把 `inspectQuit`/`prepareStop`/`resume`/`stop` 映射到当前 `HostSession`，Host 不存在或处于故障态时按已知空闲返回并走无 Host 停止；`onFinalConfirm` 置 `quitting`、回收代理并停止自动恢复，`forceExit` 仅终止仍存活的 Host。菜单、托盘、标题栏 `Ctrl+Q`、桥接 `requestQuit` 与 `before-quit` 全部经 `quitRequestHandler` 进入 `requestQuit`；`before-quit` 在协调器就绪前保留旧 `quitApplication` 回退。协调器返回 `done`/`forced` 后由 `finishQuit` 解除关闭拦截、销毁托盘并 `app.quit()`；取消或保存失败不销毁托盘、不冻结写入。应用协议入口在退出准备期间拒绝新的运行/重跑请求并返回 `503 HOST_STOPPING`；草稿保存与放弃仍走受限 RPC。
- `NotificationCoordinator` 用 `createElectronNotifier()` 发送系统通知，`router` 的 `focusedRun`/`showRun`/`showWelcome` 直接读取 `WindowManager`；`events.onNotice` 处的 `noticeHook` 调用 `accept`，`onPendingCount` 更新托盘数量。点击通知走异步 `showRun`，目标无法打开时回到欢迎页。
- `RecoveryCoordinator` 接收 Host `onFault`/`onExit` 的 `host-exit` 与窗口 `render-process-gone` 的 `renderer-crash`；`promptRecovery` 把计划映射为原生对话框，Host 故障重试调用 `retryStartup`，退出按钮进入统一退出；渲染器崩溃按窗口重载或关闭对应窗口。`promptHostRecovery` 的原“重试/退出”提示改为消费恢复计划，T03 的页面保留与换代重试语义不变。工程占用/移动继续由工程路由与待处理列表提示，分类文案可供后续复用。
- Electron 测试的 `finally` 清理使用 `app.exit(0)` 绕过原生退出确认，避免无人应答对话框导致测试挂起；正式 `requestQuit`/`before-quit` 路径不绕过统一退出。

接口签名见 [apps/server README](../../../../apps/server/README.md#停止摘要与通知)、[HTTP README](../../../../packages/http/README.md#使用本包) 与 [Core README](../../../../packages/core/README.md#退出摘要写入冻结与通知意图)；桌面行为见 [apps/desktop README](../../../../apps/desktop/README.md#后台任务托盘与退出)。

## Alternatives considered

- **每个窗口根据 SSE 自行弹系统通知。** 实现最直接，页面已经订阅运行事件；但窗口隐藏、关闭或重连期间会漏报或重复，退出准备期间也没有统一的去重与点击路由。改为 Host 提交后产生意图、主进程统一处理，页面只保留页内提示。
- **把通知意图持久化，并由主进程在启动时补发未读。** 可以在主进程重启后继续提示，但需要未读状态、确认与迁移，还会把历史事件带回通知流；历史加载与回放不补发是明确要求。意图只在当前进程内产生，主进程用已见集合处理重连重复。
- **在系统通知里带运行标题或命令摘要。** 信息更多，但运行标题可能来自用户输入，审批摘要贴近命令内容，容易把命令正文、路径或模型输出带进系统通知。只使用固定文案与安全工程名，摘要只留在本地通知意图中。
- **以 Electron `Tray` 对象创建成功判定托盘可用。** 无 StatusNotifier 宿主时对象也可能创建成功，但用户看不到托盘；隐藏窗口后将无法找回。增加 `busctl` 属性查询与当前进程指示器 PID 归属校验，任何失败都最小化。
- **在没有托盘时隐藏窗口，依赖再次启动找回。** 可以省去最小化分支，但单窗口用户失去任务栏入口。改为无托盘时最小化，重复启动仍作为独立找回路径。
- **在 Service 内拒绝所有写入以冻结状态。** 会阻止运行中的内部检查点、镜像和文档写入，退出过程中反而可能丢进度。冻结只在 HTTP 门拒绝新的外部写请求，内部提交继续。
- **只从内存活动会话生成退出摘要。** 读取简单，但工程被占用或路径失效而未载入内存的非终态运行会被当作零任务。改为遍历全部非终态根运行快照，读取失败整体转未知。
- **在确认草稿时立即放弃修改，或退出超时自动结束 Host。** 前者在用户随后取消退出时丢稿，后者可能打断检查点、外部进程与数据库收尾；分别改为最终确认后放弃、超时后继续等待或经二次风险确认后强制退出。
- **把退出流程写在 `main.ts` 内并以 Electron 对话框直接驱动。** 状态分支与 UI 调用耦合后难以覆盖保存失败、未知摘要、新任务、超时和重复入口。抽出可注入状态机，原生对话框只消费 `QuitDialogRequest` 的标题、文案、按钮与默认/取消索引。

## Consequences

- 收益：Host 控制消息提供真实退出摘要与冻结，未知状态不会被当作空闲；退出协调可覆盖草稿、风险、新任务、停止等待与强制退出，且所有取消路径不提前丢稿或改变运行；通知由主进程统一去重与路由，后台与无窗口场景不缺报；托盘隐藏仅在可验证的 StatusNotifier 环境发生，托盘消失能回退到任务栏。
- 代价与边界：`QuitSummary` 与 `notice` 控制协议形状变化，`HostSession` 与主进程调用方需同步；`pendingBackground` 旧字段被移除。只读 POST 例外是一份固定列表，新增只读写方法需要同步更新。托盘检测依赖 `busctl` 与 StatusNotifier 协议，GNOME 扩展、X11/Wayland 与不同桌面环境的真实表现仍需实机验证；系统通知的实际呈现由桌面环境决定。主进程接线已落地，但真实托盘宿主消失、系统通知点击、强制退出等待、强制退出后 Host 子进程清理与不同桌面环境组合仍需实机验收；`HostSession.stop` 已设为 60 秒，以便 15 秒等待对话框先于其超时出现。托盘待处理数量来自收到的审批通知意图，启动前已存在的待审批或用户已处理但运行未终态的审批可能暂时偏高，欢迎页按运行数据展示；需要精确同步时后续可再接入摘要刷新。
- 运行恢复仍沿用 [recovery.ts](../../../../packages/core/src/runs/recovery.ts) 的顺序与既有错误码；本决策只统一恢复提示与分类，不更改检查点、后台 Shell 未知退出或资源授权的恢复语义。Host 换代与代理清理由[桌面通信决策](2026-12-19-desktop-transport-bridge.md)维护，XDG 与进程握手由[桌面 Host 运行时与 XDG](2026-12-19-desktop-host-runtime-and-xdg.md)维护。

## Testing

- [退出摘要集成](../../../../tests/integration/quit-summary.test.ts)：非终态运行、暂停、待审批、待办与后台 Shell 的重叠计数，工程列表与新修订号；[写入冻结集成](../../../../tests/integration/freeze.test.ts)：冻结后已开始运行仍提交检查点并完成；[通知意图集成](../../../../tests/integration/notifications.test.ts)：审批只通知一次、终态一次、恢复与已有待审批不补发、父子图只按根运行终态通知、摘要不含命令与路径。
- [控制协议测试](../../../../apps/desktop/tests/control.test.ts)：真实退出摘要与可空未知、`notice` 字段组合与非法消息；[Host 测试](../../../../apps/desktop/tests/host.test.ts)：真实子进程下 `inspectQuit`/`prepareStop`/`resume`/`stop` 的计数、冻结拒绝写、读取与只读校验放行、恢复后可写；[工厂测试](../../../../apps/server/tests/factory.test.ts)：`ServerHandle` 状态机、长连接不阻塞准备、幂等准备/停止、令牌校验与只读例外。
- [托盘测试](../../../../apps/desktop/tests/tray.test.ts)：宿主/指示器归属与超时、无总线、工具缺失、验证重试、菜单与点击恢复、隐藏、托盘消失回退、销毁后不再拦截；[通知协调测试](../../../../apps/desktop/tests/notifications.test.ts)：去重、聚焦抑制、历史回放、脱敏文案、点击路由、目标不可打开、系统拒绝回落待处理；[退出状态机测试](../../../../apps/desktop/tests/quit.test.ts)：保存失败定位、放弃推迟、未知摘要、二次确认、重复入口合并、停止超时与强制退出二次确认；[生命周期与恢复测试](../../../../apps/desktop/tests/lifecycle.test.ts)：界面限制模型、故障分类、合并与去重。
- [Electron 窗口测试](../../../../apps/desktop/tests/electron-app.test.ts)在显示会话可用时新增真实主进程接线场景：有运行风险时统一退出提示、弹窗挂起期间新窗口门禁、取消后 Host 仍可读、确认后 `prepareStop`/`stop` 与 Host 退出日志；关闭窗口按实际托盘可用性隐藏或最小化且页面内存草稿保留。原有 Host 意外退出、换代重试、多窗口/标题栏/原生交互与草稿关闭用例继续通过；[Electron 多窗口测试](../../../../apps/desktop/tests/electron-windows.test.ts)的关闭工程与路由行为保持不变。

未验证：真实桌面会话中的托盘宿主消失与找回、系统通知点击、强制退出等待与强制退出后的子进程清理、GNOME/X11/Wayland 组合、工程占用/移动恢复提示的真实入口，以及安装后的 DEB 行为；这些留待 T09 实机验收。Electron 测试的退出确认使用可注入的 `dialog.showMessageBox` 桩与测试清理 `app.exit(0)`，不是对原生对话框交互的替代验证。
