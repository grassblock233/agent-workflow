---
description: "提供本机 Express 入口、REST 路由、会话校验与 SSE 事件传输。"
kind: "package-reference"
---

# @weave/http

## 概述

交付查询通过 `deliveryId` 查询参数指定对象。应用命令从请求体读取该字段，见[受审接口](../../docs/backend/api.md#10-仓库和受审文件)。

`@weave/http` 组装本机回环服务使用的 Express 应用：来源与会话校验、JSON 限制、REST 路由、仓库与工程路由、终端事件与读取、SSE 编码和连接队列。业务判断、事务、回执、错误分类和数据来源由 [Core](../core/README.md) 提供，终端消息类型与错误码来自 [Terminal](../terminal/README.md)，本包不导入 DAO、Runtime 或运行状态类型。监听端口、静态页面与进程信号由 [Server](../../apps/server/README.md) 装配。

## 目录

- [使用本包](#使用本包)
- [本机 API](#本机-api)
- [工程与仓库路由](#工程与仓库路由)
- [开发备注](#开发备注)

## 使用本包

```ts
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';

const service = new Service({ filename: ':memory:' });
try {
  service.recover();
  const app = createHttp(service); // Express 应用，未监听端口
  void app;
} finally {
  await service.close();
}
```

`createHttp(service)` 只创建应用和路由，不监听端口。完整的监听、页面中间件与关闭顺序见 [Server 工厂](../../apps/server/src/factory.ts) 与 [Web 入口](../../apps/server/src/index.ts)。只创建、恢复、执行和关闭 `Service` 不需要 Express。

`createHttp(service, { auth, credential })` 支持 `web`（默认）与 `bridge`。`bridge` 要求 64 位十六进制凭证，并在来源检查、JSON 解析与 session 之前校验 `BRIDGE_TOKEN_HEADER`（`x-weave-desktop-token`）；缺失或错误的凭证返回 `403` 与 `BRIDGE_AUTH_REQUIRED`，校验通过后仍需正常会话 Cookie 与 CSRF。`web` 模式忽略该头，不会把它当作认证替代。凭证只由桌面主进程经私有 IPC 传给 Host，不进入页面或公开 API；桌面代理与 `HOST_UNAVAILABLE` 约定见[桌面应用](../../apps/desktop/README.md#通信与代理)。

`createHttp(service, { gate })` 还可传入 `HttpRequestGate`，由 Server 工厂绑定 `Service` 的写入冻结状态。门为关闭时，已通过会话校验且不属于只读动作的非安全方法返回 `503` 与 `{code:'HOST_STOPPING'}`；`GET`/`HEAD` 与只读的 `POST /workflows/validate`、`POST /providers/:id/test`、`POST /projects/:id/validate`、`POST /projects/:id/prompt-preview` 仍可用。门同时登记已进入应用的有限请求（返回请求令牌）并单独标记 `/runs/:id/events`、`/projects/:id/capability-events` 与 `/projects/:id/terminals/:terminalId/events` 事件流长连接，供 Server 在退出准备时只排空已接收的有限请求；停止时由 `Service.close()` 结束事件流与终端会话。未传入门时（Web 入口与既有调用方）路由行为不变。`HOST_STOPPING_CODE` 由本包导出。

## 本机 API

前缀 `/api/v1`。先访问 `GET /session` 获得 HttpOnly 会话 Cookie 和 CSRF 值。非 GET 请求携带 `X-Weave-CSRF`。各类命令的幂等键要求和版本来源见[身份与版本](../../docs/backend/api.md#1-身份与版本)。版本冲突为 409。服务只允许本机来源，不应向公共网络代理。请求体上限为 4 MB。

| 接口 | 约定 |
| --- | --- |
| `GET /tool-library` | 基础提示词、工具分组和工具定义 |
| `GET /node-types` | 返回节点种类、默认工具名、模块表单、端口和条件运算符 |
| `GET /specs`、`GET /specs/:id`、`POST /specs/import` | 列出设计规格、按版本读取或导入 |
| `GET /artifacts`、`POST /artifacts/:id/retry` | 查看导出记录、重试或处理冲突 |
| `GET /directories` | 浏览本机目录。选择目录后另行绑定工作区 |
| `GET /providers`、`/models`、`/workspaces`、`/agent-templates`、`/workflows` | 列当前目录；追加 ID 读取当前正文，携带 `version` 只核对内部修订值，不再返回历史版本 |
| `POST /{集合}`、`DELETE /{集合}/:id` | 发布 `{value,id?,expectedVersion?}` 或写入删除标记 |
| `PUT /providers/:id/credential`、`/workspaces/:id/grants` | 会话凭据和工作区授权，凭据不入库，不回传原值 |
| `POST /workflows/validate` | 检查 `{graph}` 的嵌套结构、资源引用和端口 |
| `POST /runs`、`GET /runs`、`GET /runs/:id` | 启动、查询历史和快照 |
| `DELETE /runs/:id` | 已结束的本机运行删除，资格见快照 `actions`；工程镜像只读 |
| `PUT /runs/:id/shell-policy` | 运行级策略，参数和优先级见 [Shell 授权](../../docs/backend/api.md#9-shell-授权) |
| `GET /workspaces/:id/git`、`POST /workspaces/:id/git` | 查看基线或确认初始化、首次提交，见[仓库接口](../../docs/backend/api.md#10-仓库和受审文件) |
| `GET /workspaces/:id/git/changes` | 只读工程目录内的文件级 Git 变更；按工程相对路径裁剪，不要求仓库根目录，不返回文件正文 |
| `POST /runs/:id/cancel` | 请求终止当前根运行并返回受理状态。最终结果以快照为准；工作台不提供手动暂停或继续，系统暂停由服务按条件恢复 |
| `GET /runs/:id/graph`、`trace`、`events` | 展开图、调用分页和 SSE。trace 可带 node、after 和 limit |
| `PUT /interactions/:id/draft`、`POST /interactions/:id/answer` | 普通问答用 answers，Shell 审批用 decision |
| `GET /runs/:id/operations/:op`、`POST /runs/:id/operations/:op/reconcile` | 查效果和补证。不会重新执行原命令 |

旧版命令由 HTTP 传入 `command`、`target`、请求键与原始载荷。Core 使用 `subject: local` 查询回执、执行事务、绑定 owner 并在提交后调度。`POST /runs/:id/operations/:op/reconcile` 在事务外进行只读 Git 补证探测，原回执仍然优先。

SSE 初次使用 `after`，重连优先 `Last-Event-ID`。持久事件有连续序号，`stream.delta`、`stream.gap`、`artifact.changed`、`workspace.policy` 和 `delivery.changed` 不更新游标。断线重连时要主动查询这些状态。游标越过持久事件高水位时收到 `snapshot.required`。慢连接的处理见[事件补读与背压](#事件补读与背压)。

### 从启动到回答

下图展示同一运行跨越两次浏览器连接的过程。图引擎通过宿主适配器保存进度。用户离开页面期间，服务仍可登记新的待办。

```mermaid
sequenceDiagram
    participant U as 画布
    participant H as HTTP
    participant C as 应用服务
    participant W as 图引擎
    participant D as 存储
    U->>H: 提交模板版本、输入和资源绑定
    H->>C: 转为运行启动命令
    C->>W: 校验并启动
    W->>D: 保存运行和绑定版本
    C-->>H: 返回运行标识
    H-->>U: 返回运行标识
    W->>D: 保存待回答问题和检查点
    U->>H: 重新连接并查询运行
    H->>C: 查询快照
    C->>D: 查询状态和未答问题
    C-->>H: 返回当前快照
    H-->>U: 返回当前快照
    U->>H: 按交互标识提交回答
    H->>C: 提交回答命令
    C->>W: 请求恢复对应分支
```

下面的工作流有一个名为 `task` 的文本输入。示例省略同源会话 Cookie。工作区与待办标识需替换为实际值。

```http
POST /api/v1/runs
Idempotency-Key: start-17
X-Weave-CSRF: <session-csrf>
Content-Type: application/json

{"workflowId":"custom-notes","workspaceId":"ws-1","inputs":{"task":"核对标题规则"}}
```

使用返回的 `runId` 读取快照。假设待办 `i-42` 的 `revision` 为 3，问题 `q-1` 提供 `reject-empty` 选项。正式提交时使用新的命令键。

```http
POST /api/v1/interactions/i-42/answer
Idempotency-Key: answer-42-1
X-Weave-CSRF: <session-csrf>
Content-Type: application/json

{"expectedVersion":3,"answers":{"q-1":{"selected":["reject-empty"]}}}
```

同一回答重试时保持原键与载荷。另一个窗口以旧修订号提交不同回答时，重新读取当前待办。等待回答期间可以保存草稿，系统暂停解除后由服务复核并恢复原调用。其他命令的版本来源见[身份与版本](../../docs/backend/api.md#1-身份与版本)。

### 事件补读与背压

```mermaid
sequenceDiagram
    participant U as 浏览器
    participant H as HTTP
    participant C as 事件源
    participant D as 运行存储
    U->>H: 查询运行快照
    H->>C: 读取同一读视图的状态及事件高水位
    C->>D: 查询状态与事件上限
    C-->>H: 待答请求与 lastEventSeq 42
    H-->>U: 返回快照与 lastEventSeq 42
    U->>H: 订阅序号 42 之后的事件
    H->>C: 登记实时监听并读取高水位
    C-->>H: 补发 43，接续实时通知
    U->>H: 提交回答，携带版本及幂等键
    H->>C: 提交回答与恢复资格
    C->>D: 同一事务保存检查点和事件
    C-->>H: 44 interaction.answered
    H-->>U: 44 interaction.answered
```

建立事件流前，HTTP 调用 `Service.requireRun` 检查运行是否存在。运行不存在时返回 HTTP 404 和 `RUN_NOT_FOUND`。Core 的事件源提供实时监听、持久事件高水位和按页读取。HTTP 先登记监听，再读取高水位，每页最多补读 128 条，随后按顺序消费补读期间排队的通知。已发送的序号会被忽略，持久序号不连续时关闭连接；游标越过高水位时先发送 `snapshot.required` 再关闭。

连接写入受阻或正在补读时，队列默认最多容纳 512 条通知，总字节上限为 2 MiB。超限时，持久事件导致断开，瞬时通知按调用缺口记录，恢复写入后发送 `stream.gap`。心跳每 15 秒发送一次；连接关闭或服务关闭时清理监听、定时器和响应。浏览器如何重建视图见[订阅和重连](../../docs/reference/browser-sync.md#3-运行断线与阅读位置)。

## 工程与仓库路由

工程路由挂载在旧版命令路由之前，会话、CSRF 与错误格式沿用[本机 API](#本机-api)。工程资源由 [Projects](../projects/README.md) 管理，运行启动与历史查询由 [Core](../core/README.md#工程目录与工程-api) 协调：

| 接口 | 约定 |
| --- | --- |
| `GET /project-templates` | 工程模板摘要：工作流、角色与运行前提 |
| `GET /projects/recent`、`DELETE /projects/recent/:id` | 最近工程，只读探测目录，不占工程锁；删除记录不删除目录 |
| `GET /projects/recovery`、`POST /projects/recovery/retry` | 待处理恢复列表与按工程重试；`retry` 可带 `{projectId}`，返回最新列表 |
| `POST /projects`、`POST /projects/open` | 创建或打开工程。`open` 支持 `saveAs` 处理复制件；body 可带页面会话标识 `session`，成功结果附带该编辑会话的 `leaseId` |
| `POST /projects/:id/lease`、`POST /projects/:id/lease/renew` | 为页面或窗口登记编辑会话并返回 `{leaseId, projectId, path, expiresAt}`，以及按 `{leaseId}` 续约；超过 120 秒未续约回收该编辑引用 |
| `GET /projects/:id`、`PUT /projects/:id`、`POST /projects/:id/close` | 工程信息、名称与默认模型、关闭；`close` 可带 `{leaseId}`，只释放该句柄，未提供句柄时不批量释放未知持有者 |
| `GET /projects/:id/move-preview`、`POST /projects/:id/move` | 目录迁移预览与执行 |
| `GET /projects/:id/reveal` | 只读定位查询（桌面主进程）：`kind=project\|run\|delivery`，另带 `runId` 或 `artifactId`，返回 `{kind, path}`，越界/缺失/虚拟交付返回 `REVEAL_NOT_LOCAL`、`REVEAL_PATH_NOT_FOUND` 或 `ARTIFACT_NOT_FOUND` |
| `GET/POST /projects/:id/workflows`、`GET/PUT/DELETE /projects/:id/workflows/:id` | 当前工作流与布局 |
| `/projects/:id/terminals` 集合与 `/:terminalId` 子路径 | 工程终端会话列出、创建、事件流、输入、尺寸与关闭；事件流按会话游标补读并报告缺口，属于长连接；关闭与迁移工程的路由先回收所属终端并返回清理结果 |
| `GET /projects/:id/workflows/:id/form` | 运行表单字段，包含入口端口与公开输入节点 |
| `POST /projects/:id/prompt-preview` | 预览角色提示词、可用工具、环境和授权提示 |
| `POST /projects/:id/validate` | 整图校验；保存时由服务端做 draft 校验；传 `workflowId` 且 `mode:'run'` 时检查调用环 |
| `GET/POST/PUT/DELETE /projects/:id/agents[/:id]` | 工程角色当前定义；`?version=` 或按旧版本写入返回 `INVALID_VERSION` |
| `GET/POST/PUT/DELETE /projects/:id/modules[/:id]` | 工程模块当前图；新模块需要包含入口/出口的有效图，公开端口由 `endpoints` 推导，不提供历史版本 |
| `GET /projects/:id/library/agents` | 合并工程、全局与内置角色，返回作用域、当前内部版本、引用位置和当前定义 |
| `POST /projects/:id/library/agents/import`、`publish` | 从内置/全局复制当前定义到工程，或把工程角色发布为全局当前定义；处理 id、名称与并发冲突 |
| `GET /projects/:id/library/agents/:id/references`、`POST .../remove` | 查看引用；被引用时要求替换角色或取消，替换后覆盖保存工作流 |
| `GET /projects/:id/library/modules` | 内置与工程模块及工作流引用位置 |
| `POST /providers/:id/test` | 向供应商发送一次最小模型请求并分类返回地址、认证、模型或能力问题 |
| `GET /projects/:id/runs`、`POST /projects/:id/runs` | 工程运行列表与启动 |
| `GET /projects/:id/runs/:runId`、`GET .../trace`、`DELETE .../:runId` | 快照、报告与本机历史删除；无本机数据库记录时读取 `.weave/runs/`，终态/镜像只读 |
| `POST /projects/:id/runs/:runId/save-module` | 仅本机未结束运行可把根图或带子帧的节点槽当前图另存为工程模块；终态与镜像返回 `RUN_TERMINAL`，原工作流不变 |

仓库路由提供 `GET/POST /workspaces/:id/git`、`GET /workspaces/:id/git/changes` 与 `/runs/:id/delivery` 下的概览、文件列表、单文件、差异、下载、预览和应用。`git/changes` 只返回当前工程目录内、按工程相对路径排列的文件级状态，不要求工程位于仓库根；原 `git` 基线与交付接口保留仓库根目录要求。确认参数、下载名称、内容类型与预览安全头由本包决定；受审内容读取、Git 命令与结果核验由 [Delivery](../delivery/README.md) 提供。文件与差异直接来自 Git 对象，HTML 预览带沙箱 Content-Security-Policy。

工程锁竞争返回 HTTP 409 与 `PROJECT_BUSY`；锁权限不足为 403 `PROJECT_LOCK_PERMISSION`，锁工具不可用为 503 `PROJECT_LOCK_UNAVAILABLE`，目录在持锁期间被替换为 409 `PROJECT_PATH_CHANGED`，清单身份不符为 409 `PROJECT_IDENTITY_MISMATCH`。旧调用方不传 `session` 时，打开与写入仅使用本次操作期间的临时锁，保持既有接口行为；错误或过期句柄的关闭、续约不会关闭其他页面或运行持有的引用。恢复待处理的工程在列表中给出 `code`、`message`、`path` 与可选名称，解除占用后重试由 Core 校验工程身份、当前资源与待核对操作。

## 开发备注

<details>
<summary>验证方式</summary>

[事件传输测试](tests/events.test.ts)使用假的 Core 事件源覆盖补读、去重、快慢连接隔离、瞬时缺口和持久队列溢出；[Core 事件源测试](../core/tests/events.test.ts)覆盖监听、取消订阅、关闭通知、高水位与分页。HTTP 行为和会话、路由顺序、仓库与工程路由由 [集成用例](../../tests/integration/)与[浏览器回归](../../tests/e2e/README.md)覆盖。可从仓库根目录执行 `node --import tsx --test packages/http/tests/*.test.ts`。

</details>

## 能力库路由

`capabilityRoutes` 在工程和运行路由之后、旧版命令兜底之前注册 `/projects/:id/library/skills`、`/skill-roots`、`/mcp/servers`、`/mcp/operations/:operationId` 与 `/mcp/credentials`，并为管理页提供 `/projects/:id/capability-events` SSE。异步动作返回 202 与操作标识，凭据读取只返回配置状态，响应统一经过服务过滤器脱敏。完整方法与失败语义见[接口参考](../../docs/backend/api.md#13-能力库技能与-mcp)。
