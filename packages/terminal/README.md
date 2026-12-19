# @weave/terminal

本包为工程工作台提供本机交互式终端会话：按工程目录启动 shell，处理输入顺序、窗口尺寸、输出回滚区、断线补读和进程树清理。它不接入 Agent 工具、运行快照、轨迹或审批记录；终端输入/输出只存在于宿主内存与当前事件流中，服务重启后旧会话不会恢复。会话归属与 Web 界面规则见[工程终端与 Git 变更](../../docs/guides/workspace.md)，接口与传输见[工程接入与接口边界](../../docs/development/integration.md#3-终端会话接口)。

[Core](../core/README.md) 持有 `TerminalManager` 并在启动、关闭工程和服务关闭时驱动它；[@weave/http](../http/README.md) 挂载 `/projects/:id/terminals` 路由，把会话绑定到当前浏览器 Cookie 派生出的所有者标识。终端事件流与运行事件流分离，不参与运行检查点或事件序号。

## 公开入口

- `TerminalManager`：会话生命周期。`create/list/get/input/resize/watch/close` 按 `(projectId, owner, terminalId)` 校验归属；`closeProject` 停止该工程的新会话并回收进程；`openProject` 重新允许创建；`closeAll` 在服务关闭时回收全部会话并报告残留。选项可注入工程解析、`spawn`、shell、环境、回滚字节上限（默认 256 KiB）、每工程会话上限（默认 12）与清理等待时限。
- `createTerminalSpawner`：默认宿主优先通过 `node-pty` 启动真实 PTY；Host 从随包 `resources/host/node_modules/node-pty` 的运行时加载原生模块，桌面与 Web 默认都使用真实 PTY。只有原生模块缺失、ABI 不匹配或启动失败时才退化为持久 shell 进程（保留当前目录、shell 状态、Ctrl+C 信号转发、尺寸记录与进程树清理，但没有完整 TTY 行规程），并在界面标记“降级 shell”，属于错误恢复路径。测试可注入 `spawn` 或以 `prefer` 强制选择宿主实现。
- `defaultShell` / `terminalEnv`：解析用户 shell，并只向终端传递系统运行变量；供应商密钥、`WEAVE_*` 与会话 Cookie 不会进入终端环境。
- `IncrementalDecoder`：按 UTF-8 增量解码字节分片。

## 输出与游标

输出与退出事件按会话内序号递增（从 1 开始）。每个会话保留最近一段有界输出回滚区（默认 256 KiB），超出时丢弃最旧事件并记下丢弃到的序号。订阅时传入已读序号 `after`：

- `after` 落在保留范围内：回放其后的保留事件，再转入实时事件流。
- `after` 早于保留范围：返回 `gap`（`reason: 'truncated'`）并回放仍保留的事件。
- `after` 越过已产生事件：返回 `gap`（`reason: 'ahead'`），由调用方重新从 0 同步。
- 会话已退出：回放后结束；调用方按是否已看到 `exit` 决定补发 `closed`。

输入请求可带单调递增的 `seq`；同一序号重复到达时返回 `duplicate` 而不再次写入 PTY。客户端在送达结果不确定时不得自动重发输入。

## 限制

- 会话只在服务进程内存在；服务重启后终端列表为空。
- 降级 shell 模式不能运行依赖完整 TTY 的全屏程序，`Ctrl+C` 通过向子进程发送 `SIGINT` 模拟，窗口尺寸只记录并向进程发送 `SIGWINCH`。
- 进程树清理按会话首进程、进程组与父子关系收集受管进程；Linux 读取 `/proc`，其他 POSIX 宿主回退到 `ps`，Windows 使用 `taskkill /T /F`。
- 可见错误码包括 `PROJECT_NOT_FOUND`、`PROJECT_DIRECTORY_INVALID`、`PROJECT_CLOSED`、`TERMINAL_NOT_FOUND`、`TERMINAL_LIMIT_REACHED`、`INVALID_TERMINAL_SIZE`、`INVALID_TERMINAL_INPUT`、`TERMINAL_EXITED`、`TERMINAL_INPUT_FAILED`、`TERMINAL_RESIZE_FAILED`、`TERMINAL_SPAWN_FAILED`、`TERMINAL_INTERPRETER_UNAVAILABLE`、`TERMINAL_HOST_STOPPING` 与 `TERMINAL_SIGNAL_FAILED`。错误消息不包含终端输入或输出正文。

## 开发备注

<details>
<summary>验证方式</summary>

[管理器测试](tests/manager.test.ts)覆盖会话归属、输入顺序与重复序号、回滚与缺口、UTF-8 分片、退出、会话上限、关闭清理与残留报告；[宿主测试](tests/host.test.ts)在隔离临时目录验证真实 PTY 与降级 shell 的目录、环境、尺寸、中断和进程树清理。HTTP 路由、会话与 CSRF 校验、归属隔离、事件流与关闭工程见 [HTTP 终端测试](../http/tests/terminal.test.ts)；[工作区集成](../../tests/integration/workspace.test.ts)覆盖 Git 清单范围。可从仓库根目录执行 `node --import tsx --test packages/terminal/tests/*.test.ts`。

</details>
