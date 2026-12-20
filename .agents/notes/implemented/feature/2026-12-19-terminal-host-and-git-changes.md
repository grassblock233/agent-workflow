# Agent Note: 工程终端宿主与按工程裁剪的 Git 变更清单

Status: implemented

## Problem

工作台需要让用户在当前工程目录中直接运行可输入命令的交互终端，并在右侧显示当前工程尚未提交的文件变更。运行事件流只承载工作流执行，终端输入/输出不能进入运行快照、轨迹、日志、模型上下文或审批；终端还必须处理有界输出、断线补读、输入送达不确定、进程树清理与工程关闭/迁移。

现有 `GET /workspaces/:id/git` 是受审交付的基线接口，要求工作区位于仓库根目录并返回仓库级状态；右侧只读清单需要工程位于仓库子目录时只显示工程内路径，同时不能放宽基线接口的根目录要求。终端宿主此前不存在，应用依赖中也没有原生 PTY 模块。

## Decision

工程终端由新包 [@weave/terminal](../../../../packages/terminal/README.md) 托管，由 Core 的 `Service.terminals` 持有并随服务进程创建/关闭；HTTP 在 `packages/http/src/terminal-http.ts` 挂载 `/api/v1/projects/:id/terminals`。整体工作台交互决定见[统一工作台](../architecture/2026-12-19-unified-workbench.md)。

### 终端会话与传输

- 会话只存在于服务进程内存，绑定 `(projectId, owner, terminalId)`。`owner` 是 HTTP 鉴权 Cookie 派生出的本机会话标识；每次读取、输入、尺寸、关闭与事件订阅都重新校验工程目录、工程归属与所有者，失败返回稳定错误码且不启动额外进程。会话不读写数据库、运行快照、轨迹、日志或审批。
- 默认宿主 `createTerminalSpawner` 在运行时通过 `require` 加载 `node-pty`，以真实 PTY 启动用户 shell（环境变量只保留系统运行所需白名单，不传入供应商密钥、`WEAVE_*` 或会话 Cookie）。原生模块缺失或启动失败时退化为持久 shell：保留当前目录、shell 状态、`Ctrl+C` 向子进程转发 `SIGINT`、尺寸记录与进程树清理，但没有完整 TTY 行规程；`TerminalSummary.host` 标明 `pty` 或 `shell`，客户端据此显示“降级 shell”。
- 输出与退出事件按会话内序号递增，回滚区默认保留最近 256 KiB；溢出时丢弃最旧事件并记录丢弃序号。订阅传入 `after`（或 `Last-Event-ID`）：游标在保留范围内时回放后转入实时流；早于保留范围时先发 `gap`（`truncated`）再回放保留事件；越过已产生事件时发 `gap`（`ahead`）并结束，由客户端从头同步。慢连接的事件队列有上限，溢出时断开连接，由客户端带 `Last-Event-ID` 重连补读。
- 输入通过 `POST /:terminalId/input` 按到达顺序写入，可带单调递增的 `seq`；同一序号重复到达返回 `duplicate` 而不再次写入。客户端在结果不确定时不自动重发输入，并停止后续输入直到重新连接；服务端不提供自动重放。输出按 UTF-8 增量解码，超长输出在安全字符边界拆成事件。
- 关闭单会话或工程时先向受管进程树发送信号并按 `HUP → TERM → KILL` 升级，轮询确认进程树清空。清理未完成时响应返回 `processEnded: false` 与 `cleanup`（错误码、原因与残留进程号），列表不再保留该会话；工程关闭返回 `terminals.closed` 与 `terminals.failed`。`Service.close()` 回收全部会话并记录未完成数量，不因终端清理失败阻断数据库关闭。
- `POST /projects/:id/close` 同时结束所属终端；成功后该工程拒绝新建终端（`PROJECT_CLOSED`），直到成功取得/续约编辑会话（`POST /projects/:id/lease` 的完成事件清除标记）。`POST /projects/:id/move` 在迁移前结束终端，清理未完成时取消迁移并返回 409 `TERMINAL_CLEANUP_INCOMPLETE`；既有会话不会被切到新目录，迁移后的新会话从新目录启动。这两条路由由 `http.ts` 在 `projectRoutes` 之前注册，取代 `project-http.ts` 中的同名路由，以便在响应中附带终端清理结果。
- 终端事件流作为长连接登记，不参与退出排空；服务关闭通过终端管理器结束流。桌面代理沿用既有 `/api/v1/` 路径规则与 `Last-Event-ID` 透传，不增加白名单。

### Git 文件清单

- `packages/core/src/workspace-git.ts` 实现 `projectGitChanges(projectId, projectDirectory)`，由 `Service.workspaceChanges(projectId)` 解析已授权工程目录后调用；HTTP 路由为 `GET /workspaces/:id/git/changes`。原 `GET /workspaces/:id/git` 与交付接口的仓库根目录要求不变。
- 先解析工程真实目录与 `.git` 工作树顶层，再以工作树根目录运行 `git status --porcelain=v1 --untracked-files=all --ignore-submodules=none -z`，按 NUL 解析路径。范围以工程目录的完整路径组件判断（`app/` 不匹配 `app-old/`），响应只含工程相对路径。
- 重命名/复制分别核对两端：两端都在工程内时返回 `renamed`/`copied` 与 `originalPath`；仅在工程内一端时将移入显示为 `added`、移出显示为 `deleted`，不返回工程外另一端路径。同一路径出现多条状态时合并为一项，保留暂存区与工作区的状态字母，冲突优先，其次为删除、新增、未跟踪、类型变更、修改。
- 工程内部状态目录（路径任一段为 `.weave` 或 `.weave.*`）不进入清单，避免工程清单、运行镜像与迁移备份混入用户的 Git 页签。Git 忽略的未跟踪文件由 Git 自身排除。
- 状态区分 `ready`、`unborn`（无首次提交，仍列出已暂存与未跟踪文件）与 `missing`（工程或其上级目录没有 `.git`，返回空列表）。仓库存在但无法读取（例如 `.git` 不可读或损坏）返回 `REPOSITORY_UNAVAILABLE`；`git` 不可用为 `GIT_UNAVAILABLE`，其他读取失败为 `GIT_CHANGES_FAILED`；未知工程为 `PROJECT_NOT_FOUND`，目录已丢失或路径改变沿用 `PROJECT_PATH_CHANGED`/`PROJECT_DIRECTORY_INVALID`。清单只返回路径与状态字段，不读取文件正文、差异、历史或分支。

### 客户端组件

- `packages/client/src/projects/TerminalPanel.tsx` 使用 `@xterm/xterm` 与 `@xterm/addon-fit` 渲染输出、处理键盘/粘贴与窗口自适应；`packages/client/src/projects/GitChanges.tsx` 只读展示状态标记与工程相对路径。两者通过 `packages/client/src/api/workspace.ts` 访问新接口；该封装不自动重试终端输入/创建/关闭，网络失败时返回 `TERMINAL_INPUT_UNCERTAIN` 等明确错误。
- 终端面板在首次真正可见（或 `active` 为真）且工程没有会话时自动创建一个会话，不因面板隐藏而启动进程；选中的会话编号写入浏览器会话存储以便返回时恢复。Git 面板在打开、切回前台、手动刷新与 `refreshKey` 变化时读取，可见期间每 5 秒刷新，合并并发请求并丢弃切换工程后的过期响应。

### 桌面端限制

- 桌面 Host 由 esbuild 打包为 `resources/host/host.mjs`，资源允许清单当前拒绝 `node_modules`；`node-pty` 通过运行时 `require` 加载，不进入 Host 产物。因此 Web 与开发服务加载真实 PTY，随包桌面默认使用降级 shell。启用随包真实 PTY 需要按 [桌面应用说明](../../../../apps/desktop/README.md) 复制目标平台的 `node-pty` 运行时并同步资源允许清单、清单校验、许可证与桌面测试；本批不改变该资源的禁止规则。

## Alternatives considered

- **用 WebSocket 承载终端双向流** — WebSocket 可减少请求数并在同一连接上发送输入，但需要为桌面代理与会话 Cookie 另建握手和鉴权路径。采用 SSE 输出加 POST 输入可复用现有同源 Cookie/CSRF、桌面代理透传与 `Last-Event-ID` 重连；输入用 `seq` 去重处理重复请求。
- **用通用请求封装发送终端输入** — 通用封装会自动重试网络失败的非安全请求并保存命令回执，这会让输入在送达不确定时被重发。终端改用独立封装，输入失败时停止并提示重新连接；服务端仍用 `seq` 去重兜底。
- **把 node-pty 立即打进桌面资源** — 可在随包桌面获得真实 PTY，但会突破当前资源清单对 `node_modules` 的禁止规则，还要按 Linux/Windows 分发原生产物并改写多处打包测试与许可证收集。本批先保持桌面可构建并降级运行，把随包原生模块作为独立打包决策，避免以终端功能为由放宽整包资源边界。
- **客户端裁剪仓库级 Git 状态** — 直接返回完整仓库列表再由面板过滤实现简单，但会把上级仓库其他目录的路径和状态发送给浏览器，且客户端很难正确处理重命名跨界。范围裁剪与重命名边界判断放在服务端。
- **把 `.weave/` 作为普通未跟踪文件列出** — Git 的原始状态确实包含工程内部目录，但工程清单、运行镜像与迁移备份属于应用状态，不应出现在用户的待提交清单。选择按路径段排除 `.weave` 与 `.weave.*`。
- **只保留降级 shell，不引入原生依赖** — 降级 shell 能运行大多数命令并清理进程，但 readline、全屏程序、窗口尺寸与 `Ctrl+C` 语义不完整，无法满足交互终端目标。因此安装 `node-pty` 作为默认宿主，同时保留降级路径与可注入宿主供测试。

## Consequences

- **收益**：终端会话与运行、快照、日志和审批完全分离；归属、有界缓冲、缺口、输入去重和进程清理都有稳定错误码与测试覆盖。Git 清单不会泄露仓库其他目录路径，工程子目录与特殊路径均保持原值；基线接口不受影响。
- **代价与已知上限**：终端会话不跨服务重启保留，也没有持久化回滚区；降级 shell 缺少完整 TTY 行规程。随包桌面目前使用降级 shell，真实 PTY 需要后续打包改动。
- **维护注意**：`http.ts` 中注册的 `/projects/:id/close`、`/projects/:id/move` 与编辑会话完成钩子取代或依赖 `project-http.ts` 的对应路由；调整工程关闭/迁移路由时应保持终端回收与关闭标记清除语义同步。终端清理失败只报告残留，不承诺强制终止所有孤儿进程；若系统不允许发送信号，`remaining` 会保留相关 PID。
- **重访信号**：桌面端需要核对真实 PTY 与原生清理时，应落地 `node-pty` 随包方案并更新资源允许清单与桌面测试；若终端需要跨重启恢复或持久历史，需要重新设计存储与归属边界。

## Verification

- 终端管理器、真实 PTY/降级 shell 与 HTTP 路由：[manager.test.ts](../../../../packages/terminal/tests/manager.test.ts)、[host.test.ts](../../../../packages/terminal/tests/host.test.ts)、[terminal.test.ts](../../../../packages/http/tests/terminal.test.ts)。
- 真实 Shell 的宿主测试和工作台浏览器回归使用[隔离夹具](../testing/2026-12-20-isolated-terminal-tests.md)。
- Git 清单范围、重命名跨界、特殊路径、空仓库/无仓库/读取失败、HTTP 路由与根目录基线：[workspace.test.ts](../../../../tests/integration/workspace.test.ts)。
- 包边界与依赖声明：[package-boundaries.test.ts](../../../../tests/integration/package-boundaries.test.ts)。
- 命令：`node --import tsx --test packages/terminal/tests/*.test.ts packages/http/tests/*.test.ts tests/integration/workspace.test.ts` 与 `node --import tsx --test tests/integration/package-boundaries.test.ts`。

元数据过滤决定由[工程 Git 待办](2026-12-19-project-git-readiness.md)取代，目录范围和只读约束不变。
