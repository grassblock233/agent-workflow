# Agent Note: 拆出 HTTP 与 SSE 传输包

Status: implemented

## Problem

本机入口此前全部留在 `@weave/core`：`http.ts` 直接持有 Express 应用、路由、错误映射和旧版命令分派，`project-http.ts` 与 `repository-http.ts` 直接读取 `Service`、`db`、`library` 与 `repositories`，`events.ts` 把事件订阅、持久补读、队列与 Express `Response` 写在一起。结果是 Core 无法在没有 Express 的进程中使用，路由中的业务判断无法脱离 HTTP 单独验证，SSE 传输也只能连着真实数据库测试。

## Decision

建立 `@weave/http`，由它组成 Express 应用、中间件、REST 路由与 SSE 连接传输；Core 保留查询、命令、错误分类与持久事件源。

- `@weave/http` 提供 `createHttp(service, options)`，持有 `http.ts`、`project-http.ts`、`repository-http.ts` 与 SSE 传输。它只依赖 `@weave/core` 与 Express，不导入 DAO、Runtime 或运行状态类型。Server 提供无副作用的服务工厂，按显式配置装配并监听端口；Web 入口负责挂载 Vite 或静态页面并处理进程信号，边界见[Server 工厂](2026-12-19-server-factory.md)。`options` 的 `auth: 'bridge'` 与 `credential` 在来源、JSON 与 session 之前校验桌面凭证头；普通 Web 模式忽略该头，原有来源、会话与 CSRF 规则不变，取舍见[桌面通信决策](2026-12-19-desktop-transport-bridge.md)。
- HTTP 只解析路径、查询参数、请求体与响应头，并调用 Core 提供的入口。工程与仓库路由、旧版命令路由的挂载顺序、来源与会话校验、4 MB JSON 限制、CSRF、`Cache-Control`、预览安全头与下载文件名保持不变。
- Core 的新查询入口为 `toolCatalog`、`nodeCatalog`、`resourceCollections`、`resourceRows`、`resourceItem`、`runSummaries`、`artifacts`、`specifications` 与 `specification`。旧版命令的构造仍由 HTTP 完成：HTTP 生成 `command`、`target`、请求键与原始载荷，交给 `Service.legacyCommand`；回执查询、事务内业务执行、owner 绑定、回滚、提交后动作和 Git 补证探测留在 Core。
- 待办命令在 HTTP 层拆分路径后解码交互 ID，以同一个原始 ID 构造回执目标并查找运行。`question:<调用 ID>` 等交互 ID 包含分隔用的冒号，路径中使用 `%3A`；运行检查点仍保存原始值。[工作台浏览器回归](../../../../tests/e2e/studio.mjs)覆盖这类 ID 的草稿和正式回答。
- 错误分类由 Core 的 `describeError` 提供，返回脱敏后的 `status`、`code`、`message` 与冲突的 `currentVersion`；HTTP 错误中间件只负责发送。`Command` 类型由 Core 导出给仓库路由使用，HTTP 不再依赖 DAO 类型。
- 事件拆成两层：Core 的 `Events` 实现 `RunEventSource`，提供 `publish`、`listen`、`highWater`、`page` 与 `close`，只负责持久事件读取、实时通知分发和关服通知；HTTP 的 `subscribeEventStream` 持有 `Response`、补读循环、128 条分页、512 条/2 MiB 队列、`drain` 等待、15 秒心跳与连接清理。HTTP 先登记监听再读取高水位，行为仍遵守序号去重、缺号断开、`snapshot.required`、瞬时 `stream.gap` 与持久溢出断开。
- SSE 在发送响应头前通过 `Service.requireRun` 检查运行存在性。DAO 只查询记录是否存在，HTTP 无需接收完整运行快照。
- 每个订阅独立取消和关闭，取消可重复调用。发送回调同步抛错时先注销，再通知该订阅关闭。关闭回调的异常也在订阅内处理。数据库已经提交，若让异常穿透提交回调，会跳过其他通知、镜像和调度。诊断只记录运行 ID 和失败阶段，连接可按持久游标重新补读。
- Core 删除 `createHttp` 导出与 Express 依赖；调用方（Server、集成测试、E2E 与示例）改为导入 `@weave/http`。旧格式基线生成脚本与样本已随单份资源格式退出，不随拆包改写。

## Alternatives considered

- 保留 `createHttp` 在 Core，仅把路由文件挪到目录内。这样 Core 仍保留 Express 依赖，`new Service()` 无法离开 Express 使用，也无法验证“Core 运行不需要 HTTP 包”。
- 把 HTTP 路由放进 Server 应用。集成测试与 Core 示例都需要启动 Server 进程或复制一份路由，路由行为无法作为独立包复用，边界测试也无法按包检查 HTTP 依赖。
- 把 SSE 传输继续放在 Core 的 `events.ts`。传输持有 `Response`、队列与心跳，会迫使 Core 依赖 Express；补读和慢连接测试也只能连着真实数据库运行。
- 为事件新建通用消息总线包。当前只有本机运行事件与一种 SSE 传输，没有第二个消费者；增加通用事件层只会引入额外抽象与状态归属问题。

## Consequences

Core 可以在没有 Express 的进程中创建、恢复、执行和关闭；本机接口成为独立包，路由和传输测试不再需要构造数据库或完整 Service。HTTP 与 Core 之间只通过公开方法和类型交互，包边界测试在 `@weave/http` 出现后自动启用 P3 规则：Core 不得依赖 Express 或 HTTP 包，HTTP 不得访问 DAO、Runtime、`Job` 或 `Runtime`。

路由路径与请求字段仍需在 HTTP 包内维护；新增业务查询或命令时在 Core 增加入口，再由 HTTP 调用，避免路由重新读取 DAO 或运行对象。错误状态映射集中在 `describeError`，修改错误码与冲突语义时同步检查它和 `docs/backend/api.md`。[Server 工厂](../../../../apps/server/src/factory.ts)仍依赖 Express 提供静态资源，因此 Express 仍是根锁文件中的依赖。

事件源测试与传输测试分开：传输用假的 `RunEventSource` 验证分页、去重、队列、缺口与独立连接；集成和浏览器回归验证真实运行、重连、审批与恢复。旧格式基线脚本与样本已退出，不属于新入口的调用方；当前资源、归档与只读历史的验证见[工作台契约测试](../../../../tests/integration/workbench-contract.test.ts)与[测试策略](../../../../docs/development/testing.md)。

## Testing

[HTTP 传输测试](../../../../packages/http/tests/events.test.ts)覆盖补读超过一页、无效游标、瞬时缺口、持久队列溢出与慢连接隔离；[服务工厂测试](../../../../apps/server/tests/factory.test.ts)覆盖 `bridge` 凭证、会话/CSRF 与 Web 忽略凭证头；[事件源测试](../../../../packages/core/tests/events.test.ts)覆盖监听、取消订阅、关闭通知、高水位与分页；[服务集成](../../../../tests/integration/service.test.ts)、[工程集成](../../../../tests/integration/projects.test.ts)、[库集成](../../../../tests/integration/library.test.ts)与[浏览器回归](../../../../tests/e2e/README.md)覆盖会话、路由顺序、回执重放、运行快照与 SSE。包边界由[包边界测试](../../../../tests/integration/package-boundaries.test.ts)约束。
