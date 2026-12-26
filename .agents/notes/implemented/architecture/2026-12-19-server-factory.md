# Agent Note: 为桌面 Host 抽出无副作用的 Server 启动工厂

Status: implemented

## Problem

`apps/server/src/index.ts` 在模块顶层读取根目录 `.env`、按环境变量创建 `Service`、挂载 Vite 或静态资源并监听端口；导入该入口就会启动服务并注册进程信号。桌面 Host 需要在同一进程内复用 Core、HTTP、模板、默认模型与日志装配，同时自行决定路径、监听地址与生命周期；继续通过环境变量和命令行驱动入口会混用 Web 配置，也无法保证导入无副作用。本机测试与嵌入宿主同样需要可控的随机端口和幂等关闭。

## Decision

本文涉及的工作树与受审交付相关契约以[共享工作区决策](2026-12-26-shared-workspace.md)为准。其余约束继续适用。

[`apps/server/src/factory.ts`](../../../../apps/server/src/factory.ts) 导出 `startServer(config)`，作为 Server 的唯一装配点。工厂不读取 `.env`、不解析命令行、不导入 Vite、不注册进程信号、不修改 `process.env`；调用方显式传入模板目录、数据库路径、状态目录、工作树根目录、默认供应商与模型、日志回调、并发限制、回环监听地址与页面中间件，`auth` 默认 `web`，`bridge` 还需传入 `credential`。`startServer` 完成模板装载、HTTP 应用组装、运行恢复与监听，返回实际地址 `http://host:port` 与幂等关闭句柄 `close`；`listen.port` 为 0 时由系统分配。`close` 停止接收新连接，等待页面中间件与 Service 收尾并关闭全部连接；重复或并发调用共享同一次关闭。

- 页面资源通过 `web` 注入：`{ static }` 挂载静态目录与 SPA 回退，`{ mount(app, http) }` 在 API 路由后挂载开发中间件并可返回清理函数；省略 `web` 时只提供 API。
- Web 入口 [`apps/server/src/index.ts`](../../../../apps/server/src/index.ts) 保留 `dotenv`、环境变量解析、`--production` 选择 `dist`、Vite 创建、`SIGINT`/`SIGTERM` 处理与启动日志，通过 `@weave/server/factory` 调用工厂；现有 `npm run dev`、`npm run build`、`npm start` 的默认端口、环境变量与日志行为不变。
- 鉴权模式为 `auth?: 'web' | 'bridge'`。`web` 与现有 Web 流程相同；`bridge` 要求 64 位十六进制 `credential`，工厂在创建数据库与 Service 前校验缺失或格式错误，并把模式与凭证传给 `@weave/http`。`bridge` 的凭证头校验、来源与会话规则见[桌面通信决策](2026-12-19-desktop-transport-bridge.md)。工厂只接受回环监听地址。
- 同一 `ServerHandle` 额外提供真实退出摘要、写入冻结、通知意图订阅与 `prepareStop`/`resume`/`stop` 幂等状态机；`ServerConfig.onNotice` 在恢复检查前注册。HTTP 写入门与只读例外、冻结与摘要的 Core 语义、桌面退出状态机见[后台任务与异常恢复决策](2026-12-19-desktop-background-lifecycle.md)，字段与调用约定见[服务说明](../../../../apps/server/README.md#停止摘要与通知)。
- 包导出同时提供 `@weave/server/factory` 与原有 `@weave/server` 入口；禁止桌面 Host 导入会自行监听的 Web 入口。
- HTTP 路由与 SSE 传输的职责边界仍由[HTTP 与 SSE 传输包](2026-12-18-http-and-sse-package.md)维护。

## Alternatives considered

- **让桌面 Host 直接导入现有 Web 入口并注入环境变量。** 入口在模块顶层读取 `.env`、监听端口并注册信号，导入即产生副作用；多个宿主无法共享同一装配点，也无法让 Host 自行管理路径、密钥和关闭时机。
- **由桌面 Host 启动现有 Web 子进程。** 可以复用入口，但会引入第二个进程以及额外的端口发现、退出与故障传播协议，Host 无法在同一进程内持有 Service 并按其生命周期停止。
- **把工厂移入独立包。** 当前只有 Web 入口与未来的桌面 Host 两个调用方，工厂仍依赖 Core、HTTP、Express 与模板路径；新增包会增加依赖方向与构建步骤，没有带来额外边界。
- **在抽出工厂的改动中同时实现 `bridge` 鉴权并修改 HTTP 校验。** 当时桌面凭证、来源与换代规则尚未定稿，提前改动 HTTP 校验会混合两个任务并影响现有 Web 会话流程；该部分随后由[桌面通信决策](2026-12-19-desktop-transport-bridge.md)实现，工厂只保留模式与凭证校验。

## Consequences

- **收益**：桌面 Host、集成测试与嵌入宿主可以按显式配置启动相同服务，使用系统分配端口并重复关闭；Web 入口仍是唯一处理环境与开发工具的位置，现有启动、恢复与关闭测试继续覆盖它。
- **代价与已知上限**：工厂配置字段与 Web 入口的环境变量映射需要保持一致，新增配置项时两处同步。默认模型、日志过滤与环境变量默认值留在 Web 入口，桌面 Host 必须提供完整默认值。工厂当前拒绝非回环 `listen.host`，如需其他监听方式要重新评估安全边界；`bridge` 的凭证由调用方生成并经私有通道传入，工厂不负责凭证分发与日志脱敏。

## Testing

[服务工厂测试](../../../../apps/server/tests/factory.test.ts)覆盖随机回环端口、显式模板与路径、环境隔离、`bridge` 凭证校验与会话/CSRF、Web 忽略凭证头、静态与中间件注入、停止状态机与写入冻结以及重复和并发关闭；[Web 入口测试](../../../../apps/server/tests/web-entry.test.ts)覆盖环境变量、Vite 中间件与 SIGTERM 关闭。[服务集成](../../../../tests/integration/service.test.ts)、[退出摘要](../../../../tests/integration/quit-summary.test.ts)、[通知意图](../../../../tests/integration/notifications.test.ts)、[写入冻结](../../../../tests/integration/freeze.test.ts)与[关闭集成](../../../../tests/integration/shutdown.test.ts)覆盖退出摘要、通知、冻结与原有恢复/关闭行为；桌面通信验证见[桌面通信决策](2026-12-19-desktop-transport-bridge.md)。
