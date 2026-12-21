# @weave/server

本机进程的启动入口与可复用服务工厂。工厂按显式配置打开 [Core 服务](../../packages/core/README.md)、通过 [@weave/http](../../packages/http/README.md) 提供本机 API、恢复未完成运行、监听指定地址并返回关闭句柄。Web 入口在工厂之上读取 `.env` 与环境变量、解析命令行、挂载 Vite 或静态页面并响应退出信号。仅监听回环地址，不支持公网部署。

## 工厂

从 `@weave/server/factory` 导入 `startServer`。工厂不读取 `.env`、不解析命令行、不导入 Vite、不注册进程信号，也不修改进程环境；调用方提供路径、默认模型、日志与并发限制，适合桌面 Host 和集成测试。

`startServer(config)` 返回 `ServerHandle`：`address` 是包含实际端口的 `http://host:port`，`listen.port` 为 0 时由系统分配。`close()` 停止接收新连接，等待页面中间件与 Service 收尾，并关闭所有连接；重复或并发调用共享同一次关闭。监听地址只接受 `127.0.0.1`、`localhost` 或 `::1`。句柄还暴露退出摘要、写入冻结、通知订阅与幂等停止状态机，见[停止、摘要与通知](#停止摘要与通知)。

| 配置项 | 说明 |
| --- | --- |
| `templates` | 角色与内置工作流模板目录。 |
| `database` | SQLite 数据库路径，`:memory:` 使用临时内存库。 |
| `stateDir` | 最近工程与凭据所在的本机状态目录。 |
| `worktrees` | 任务工作树根目录，省略时使用工作树模块的默认位置。 |
| `defaults` | 首次建库使用的供应商、模型与凭据，字段与 Core `Service` 的 `defaults` 一致。 |
| `log` | 诊断事件回调，接收事件名与字段。 |
| `limits` | `active`、`nodes`、`models` 并发上限，省略时使用 Core 默认值。 |
| `listen` | `{ host, port }` 监听地址。 |
| `web` | `{ static }` 提供静态目录与 SPA 回退；`{ mount(app, http) }` 在 API 之后注入页面中间件，可返回关闭函数。省略时只提供 API。 |
| `auth` | 鉴权模式，默认 `web`；`bridge` 用于桌面 Host，要求同时提供 64 位十六进制的 `credential`。 |
| `credential` | `auth: 'bridge'` 时由主进程经私有 IPC 传入的 32 字节随机凭证；缺失或格式非法时工厂在创建数据库与 Service 前拒绝。 |
| `onNotice` | 订阅 Host 业务通知意图的回调，在恢复检查前注册；恢复、回放与重连不补发历史事件。 |

`web` 沿用现有本机会话流程，并忽略桌面凭证头。`bridge` 要求请求先通过内部凭证头（`x-weave-desktop-token`）的常量时间校验，再进入来源检查、JSON 解析、会话与 CSRF 校验；缺少或错误凭证返回 `403` 与 `BRIDGE_AUTH_REQUIRED`，且不建立会话。桌面 Host 与主进程内部就绪检查由[桌面应用](../../apps/desktop/README.md#通信与代理)使用该模式；来源、会话与 CSRF 规则仍由 [@weave/http](../../packages/http/README.md#使用本包)维护。

## 停止、摘要与通知

`ServerHandle` 在 `address` 与 `close` 之外提供以下能力，供桌面 Host 的控制消息与退出流程使用：

| 成员 | 约定 |
| --- | --- |
| `quitSummary()` | 读取真实退出摘要：`activeRuns` 为非终态根运行总数，`pausedRuns`、`pendingApprovals`、`pendingInteractions`、`backgroundProcesses` 为可重叠子集，另有 `projects`、`runs` 与 `revision`。查询失败时返回计数为 `null` 的未知摘要，调用方不能当作零任务。 |
| `subscribeNotices(listener)` | 订阅提交后的通知意图，返回取消订阅函数；与 `onNotice` 同时生效。 |
| `freezeWrites(frozen = true)` / `writesFrozen()` | 冻结或恢复新的外部写请求；冻结期间非安全方法返回 `503 HOST_STOPPING`，读取、只读校验/预览与内部检查点写入继续。停止阶段不能解冻。 |
| `prepareStop(options?)` | 从 `ready` 进入 `preparing`：冻结写入、等待调用时已进入应用的有限请求完成（默认最多 2 秒），返回 `{token, summary}`；重复调用返回同一令牌。 |
| `resume()` | 从 `preparing` 回到 `ready` 并恢复接收写请求；重复调用幂等。 |
| `stop(token, options?)` | 校验令牌后进入 `stopping`：停止接受新连接、等待已接收有限请求（默认最多 5 秒）、关闭长连接并只调用一次 `Service.close()`，最后进入 `stopped`；重复调用与令牌不匹配分别幂等返回或拒绝。 |
| `stopState()` | 当前停止状态：`ready`、`preparing`、`stopping` 或 `stopped`。 |

直接调用 `close()` 仍可用于 Web 入口与测试：它先冻结写入，再停止监听并共享同一次最终关闭；`stop` 与 `close` 不会重复执行收尾。运行、能力库与终端事件流不参与有限请求排空，停止时随 `Service.close()` 结束；`Service.close()` 同时结束本进程持有的工程终端会话并释放工程锁。通知意图、退出摘要和冻结的 Core 语义见 [@weave/core](../../packages/core/README.md#退出摘要写入冻结与通知意图)，HTTP 门与只读例外见 [@weave/http](../../packages/http/README.md#使用本包)，桌面侧状态机见[后台任务与异常恢复决策](../../.agents/notes/implemented/architecture/2026-12-19-desktop-background-lifecycle.md)。

验证覆盖见[工厂测试](tests/factory.test.ts)的状态机、冻结、只读例外、`resume`、幂等停止与事件流收尾，以及 [Core 退出摘要集成](../../tests/integration/quit-summary.test.ts)、[通知意图集成](../../tests/integration/notifications.test.ts)、[写入冻结集成](../../tests/integration/freeze.test.ts)与[Host 控制消息测试](../../apps/desktop/tests/host.test.ts)。

## 配置

以下环境变量、命令行参数和页面资源由 Web 入口处理，工厂不读取。根目录 `.env` 在 Web 入口启动时读取，已有环境变量优先。`PORT` 默认 3000，`WEAVE_DB` 指定 SQLite 路径（默认在根目录 data/workflows.sqlite，可用 :memory: 运行临时实例），`WEAVE_STATE_DIR` 指定本机状态目录（默认 data），诊断文件位于 logs。

首次建库使用 `WEAVE_PROVIDER_URL`、`WEAVE_PROTOCOL`、`DEEPSEEK_MODEL`、`WEAVE_MODEL_WINDOW`、`WEAVE_OUTPUT_LIMIT` 初始化供应商和模型。地址填写协议根地址。`WEAVE_PROTOCOL=responses` 选择 Responses，其他值使用 Chat Completions。官方 `deepseek-flash` 默认窗口为 1,048,576 Token，单次最大输出为 393,216 Token。显式设置的容量优先。其他模型或第三方地址缺省时使用 128,000 和 65,536。官方 Flash 指定更小的窗口且未指定输出时，输出回退到 65,536，较小窗口需配套设置合适的输出上限。详见[环境示例](../../.env.example)和[预算算例](../../packages/context/README.md#预算算例)。

[资源目录](../../packages/core/src/catalog.ts)只自动升级未删除的第 1 版默认模型。默认供应商须存在，除容量外的字段及字段数量须与启动默认值一致。以下两种变更通过模型校验后发布新版本，已启动的运行保留原绑定。其他既有资源通过设置中的模型配置修改。

- 官方默认连接的 `deepseek-flash` 从 128,000 窗口和 8,192 或 65,536 输出升级到上述默认容量。
- 窗口保持不变时，兼容从 8,192 输出升级到 65,536 的配置。

`DEEPSEEK_API_KEY` 只供匹配默认供应商地址和协议的连接使用。

`WEAVE_ACTIVE_RUNS`、`WEAVE_COMPUTE_NODES`、`WEAVE_MODEL_REQUESTS` 分别控制活跃运行、每根运行的计算节点和全局模型并发，默认 4、8、4。数值配置使用正安全整数。

## 运行

从根目录运行 `npm run dev`，开发模式由 Web 入口通过工厂把 Vite 中间件接在 API 后。生产模式加载 dist：先执行根目录 `npm run build` 再以 `npm start` 启动生产入口。SIGINT 和 SIGTERM 停止接收连接，关闭开发中间件并清理宿主资源。工作树和数据库保留在本机。

开发与生产默认共用同一数据库，切换模式前先停止原进程。可用 `WEAVE_DB=:memory: PORT=3100 npm run dev` 启动临时数据库实例。内存库退出后不保留运行和资源，Shell、文件写入和 Git 命令的实际效果仍保留在本机。
