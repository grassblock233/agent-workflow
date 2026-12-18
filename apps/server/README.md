# @weave/server

本机进程的启动入口与可复用服务工厂。工厂按显式配置打开 [Core 服务](../../packages/core/README.md)、通过 [@weave/http](../../packages/http/README.md) 提供本机 API、恢复未完成运行、监听指定地址并返回关闭句柄。Web 入口在工厂之上读取 `.env` 与环境变量、解析命令行、挂载 Vite 或静态页面并响应退出信号。仅监听回环地址，不支持公网部署。

## 工厂

从 `@weave/server/factory` 导入 `startServer`。工厂不读取 `.env`、不解析命令行、不导入 Vite、不注册进程信号，也不修改进程环境；调用方提供路径、默认模型、日志与并发限制，适合桌面 Host 和集成测试。

`startServer(config)` 返回 `{ address, close }`。`address` 是包含实际端口的 `http://host:port`，`listen.port` 为 0 时由系统分配。`close()` 停止接收新连接，等待页面中间件与 Service 收尾，并关闭所有连接；重复或并发调用共享同一次关闭。监听地址只接受 `127.0.0.1`、`localhost` 或 `::1`。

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

`web` 沿用现有本机会话流程，并忽略桌面凭证头。`bridge` 要求请求先通过内部凭证头（`x-weave-desktop-token`）的常量时间校验，再进入来源检查、JSON 解析、会话与 CSRF 校验；缺少或错误凭证返回 `403` 与 `BRIDGE_AUTH_REQUIRED`，且不建立会话。桌面 Host 与主进程内部就绪检查由[桌面应用](../../apps/desktop/README.md#通信与代理)使用该模式；来源、会话与 CSRF 规则仍由 [@weave/http](../../packages/http/README.md#使用本包)维护。

## 配置

以下环境变量、命令行参数和页面资源由 Web 入口处理，工厂不读取。根目录 `.env` 在 Web 入口启动时读取，已有环境变量优先。`PORT` 默认 3000，`WEAVE_DB` 指定 SQLite 路径（默认在根目录 data/workflows.sqlite，可用 :memory: 运行临时实例），`WEAVE_STATE_DIR` 指定本机状态目录（默认 data），诊断文件位于 logs。

首次建库使用 `WEAVE_PROVIDER_URL`、`WEAVE_PROTOCOL`、`DEEPSEEK_MODEL`、`WEAVE_MODEL_WINDOW`、`WEAVE_OUTPUT_LIMIT` 初始化供应商和模型。地址填写协议根地址。`WEAVE_PROTOCOL=responses` 选择 Responses，其他值使用 Chat Completions。默认模型为 `deepseek-flash`，窗口为 128,000 Token，单次输出为 65,536 Token。详见[环境示例](../../.env.example)和[预算算例](../../packages/context/README.md#预算算例)。

[资源目录](../../packages/core/src/catalog.ts)仅在以下条件同时成立时升级默认模型。当前记录未删除、版本为 1、单次输出为 8,192，其他字段及字段数量与启动默认值相符，新输出设置为 65,536。默认供应商须存在且模型校验通过。升级发布新版本，旧运行保留原绑定。修改环境变量不会覆盖其他既有资源，请通过模型库发布新值。

`DEEPSEEK_API_KEY` 只供匹配默认供应商地址和协议的连接使用。

`WEAVE_ACTIVE_RUNS`、`WEAVE_COMPUTE_NODES`、`WEAVE_MODEL_REQUESTS` 分别控制活跃运行、每根运行的计算节点和全局模型并发，默认 4、8、4。数值配置使用正安全整数。

## 运行

从根目录运行 `npm run dev`，开发模式由 Web 入口通过工厂把 Vite 中间件接在 API 后。生产模式加载 dist：先执行根目录 `npm run build` 再以 `npm start` 启动生产入口。SIGINT 和 SIGTERM 停止接收连接，关闭开发中间件并清理宿主资源。工作树和数据库保留在本机。

开发与生产默认共用同一数据库，切换模式前先停止原进程。可用 `WEAVE_DB=:memory: PORT=3100 npm run dev` 启动临时数据库实例。内存库退出后不保留运行和资源，Shell、文件写入和 Git 命令的实际效果仍保留在本机。
