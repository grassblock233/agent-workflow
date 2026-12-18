# Agent Note: 桌面通信采用固定来源协议、桥接凭证与主进程会话代理

Status: implemented

## Problem

桌面 Host 只监听本机回环端口，但同一账户下的其他本地客户端也能访问它。页面若直接使用随机端口 HTTP 地址，来源会随端口变化而改变 localStorage 与布局偏好，还要跨端口处理会话；页面若直接持有会话 Cookie 或桌面凭证，凭证会进入渲染器与通用 Cookie 存储，Host 换代时也难以收口旧连接。运行日志依赖原生 `EventSource`，交付依赖带 `download` 的链接与 Blob，只封装 `fetch` 会遗漏这两类请求；自定义协议是否能增量消费事件流、保留下载头并处理取消，在 Electron 中需要实测确认。Host 换代还必须让旧请求失败而不重载业务页面，避免丢失内存草稿。

## Decision

- **Host 桥接鉴权。** `ServerConfig` 增加 `auth: 'bridge'` 与 `credential`；主进程每次启动生成 32 字节随机凭证，只经私有 IPC 的 `init` 交给 Host，不进入命令行、环境变量、URL 或日志。Host 以 `bridge` 启动，`createHttp` 在来源检查、JSON 解析与 session 之前用 SHA-256 摘要做常量时间比较校验 `x-weave-desktop-token`，失败返回 `403 BRIDGE_AUTH_REQUIRED`。普通 Web 模式不注册该分支并忽略该头，原有 Host、Origin、会话与 CSRF 规则不变；`bridge` 通过凭证校验后仍要求会话 Cookie 与非 GET 的 CSRF。主进程与 Host 的内部就绪检查都改用凭证访问 `/api/v1/session` 与 `/api/v1/projects/recovery`。工厂在创建数据库与 Service 前校验凭证缺失或格式错误。
- **固定页面来源。** 主进程在默认持久会话中把 `weave-app://app/` 注册为标准、安全、支持 fetch 与流式响应的协议，只处理固定主机 `app`。静态资源只按随包 `resources/manifest.json` 的 `web/` 清单读取；点段、百分号编码、反斜杠、空段、控制字符、未知主机/协议、未登记资源与缺失文件都返回明确拒绝，缺失脚本不回退为 HTML；HTML 响应附带最小内容安全策略，保留 React 内联样式例外。加载页与故障页继续从本地 `pages/` 加载，`pages/index.html` 只保留为无协议入口时的骨架占位。
- **API 代理。** 只有 `/api/v1/` 下通过路径校验的请求交给当前 Host 代理；固定连接已验证的回环地址与端口，只允许 `GET`、`HEAD`、`POST`、`PUT`、`DELETE`，查询原样传递，请求体只接受 4 MB 内的 `application/json`。代理丢弃页面传入的 `Cookie`、`Authorization`、代理头、逐跳头与 `Sec-Fetch-*`，按允许列表转发 `X-Weave-CSRF`、`Idempotency-Key` 与 `Last-Event-ID`，按真实目标构造 `Host` 与 `Origin`，添加内部凭证头。上游重定向不跟随，`3xx` 转为 `502 HOST_REDIRECT_BLOCKED` 且不返回 `Location`；响应过滤 `Set-Cookie`、内部头、逐跳头与可触发新导航的头，保留状态码、业务错误体、内容类型、`Content-Disposition` 与长度。
- **私有会话与换代。** 主进程在每代 `HostProxy` 的内存中保存 `weave_session` 与 CSRF，页面只从 `GET /api/v1/session` 得到 `{"csrf"}`，后续请求由代理补 Cookie；上游以 `SESSION_REQUIRED` 拒绝时清除已存会话，下次 session 请求用凭证重新建立。Host 停止、重启、换代或意外退出时，代理清空会话并中止所有在途请求与事件流，旧代请求返回 `503` 与 `{"code":"HOST_UNAVAILABLE"}`；页面通用 Cookie 存储始终不出现内部会话。运行中的 Host 意外退出时保留已加载页面与内存草稿，回收代理并提供最小“重试/退出”提示；重试在旧进程退出后建立新世代、重新取得会话并继续使用原页面。统一恢复分类、退出复核、托盘与通知由[后台任务与异常恢复决策](2026-12-19-desktop-background-lifecycle.md)提供可注入模块，主进程接线与 T05/T06 的窗口模型一起完成。
- **流与下载。** 代理把上游响应体作为 Web 流直接交给页面，SSE 保持 `text/event-stream`、事件边界与增量到达，不聚合正文；`after` 与 `Last-Event-ID` 原样透传，既有事件顺序、缺口、快照与重连语义不变。页面取消读取、窗口关闭或切换运行会取消响应流并中止上游连接，背压经 Web 流传递。下载保留状态码与响应头并流式透传；下载来源只允许 `weave-app://app/` 及该来源创建的 `blob:`，外部 URL 与 `data:` 不进入下载流程，也不作为外部导航。保存对话框与取消后的临时文件清理沿用 Electron 默认下载流程；T06 在其上增加发起来源校验与按发起窗口回传进度/取消结果，见[桌面标题栏与原生交互](../feature/2026-12-19-desktop-titlebar-and-native-interactions.md)。
- **实测结论。** 当前锁定的 Electron 45.8.2 对 `weave-app://app/` 的原生 `EventSource` 能按块增量收到事件，`fetch` 流式读取、带 `Content-Disposition` 的协议下载与页面 Blob 下载均正常，下载不会触发外部导航。因此不需要引入同源 fetch 事件适配器或轮询，也不修改客户端的事件消费逻辑。

## Alternatives considered

- **由页面直接访问随机回环 HTTP 地址。** 实现最少，协议层没有兼容风险；但来源随端口变化，localStorage 布局偏好无法稳定复用，需要为每个端口处理会话与 CORS，页面还会直接持有会话 Cookie。固定来源加主进程代理的初始成本更高，却把会话、凭证与请求过滤集中在一处，因此选择后者。
- **在浏览器 Cookie 存储中保存 Host 会话，页面只发送网络请求。** 能复用浏览器会话管理，但随机端口会污染来源，Cookie 对同机其他页面与扩展的暴露面更大，Host 换代也无法保证旧 Cookie 立即失效。改为主进程私有内存持有 Cookie，只把 CSRF 交给页面。
- **只校验桌面凭证就放行 API。** 更简单，Host 的会话与 CSRF 校验会被绕过；一旦凭证通过代理或页面泄漏，缺少第二道防线。`bridge` 通过凭证后仍执行原有会话与 CSRF 校验。
- **让 Host 继续使用普通 Web 会话，主进程在内部自行开 session。** 本机任意进程都能先取得会话，桌面凭证形同虚设；内部探测也继续依赖无凭证的 Web 流程。改为 `bridge` 后，无凭证会话请求在建立 Cookie 前被拒绝。
- **在 Electron 中启用同源 fetch 流式事件适配或退化为轮询。** 适配器需要重写 `EventSource` 语义、重连与游标行为，轮询会破坏增量与背压假设。实测原生 `EventSource` 可用后，保留现有客户端实现。
- **把下载交给自定义临时文件管理器。** 能集中处理保存路径与取消清理，但会与后续原生保存对话框和下载进度归属重复；当前保留 Electron 下载流程，只增加来源限制与发起窗口上报（见[桌面标题栏与原生交互](../feature/2026-12-19-desktop-titlebar-and-native-interactions.md)），流取消仍由代理中止上游。

## Consequences

- 收益：桌面页面来源稳定，布局偏好与本地存储可复用；页面和预加载不接触桌面凭证、会话 Cookie 或内部请求头；Host 即使被同机其他客户端访问，没有凭证也不会建立会话；SSE 与下载保留流式体验；Host 换代时页面与草稿保留，旧请求得到可辨识的 `HOST_UNAVAILABLE`。
- 代价与边界：Host 的 `bridge` 模式与主进程代理成为新契约，新增 Host 鉴权路径与客户端请求规则需同步维护两处常量；运行中的 Host 故障与退出流程使用[后台任务与异常恢复决策](2026-12-19-desktop-background-lifecycle.md)提供的恢复分类、托盘与通知辅助模块，`main.ts` 的托盘/通知/统一退出接线仍待第二阶段；多窗口工程路由与桌面交互已分别由[桌面窗口模型](../feature/2026-12-19-desktop-window-model-and-navigation.md)与[桌面标题栏与原生交互](../feature/2026-12-19-desktop-titlebar-and-native-interactions.md)接入；页面 CSP 的最小例外随业务页面需求变化需重新验证；保存对话框与下载取消清理由 Electron 默认行为承担，安装后场景仍需 T08/T09 验证；同账户下能控制主进程或直接读取其内存的进程不在独立凭证的防护范围内。

## Testing

[服务工厂测试](../../../../apps/server/tests/factory.test.ts)覆盖 `bridge` 缺失/非法凭证拒绝、无凭证与错误凭证 403、正确凭证下的会话/CSRF 写入与 Web 忽略凭证头；[Host 测试](../../../../apps/desktop/tests/host.test.ts)以真实子进程覆盖无凭证拒绝、凭证访问、凭证不进入命令行/环境/日志与恢复摘要；[协议测试](../../../../apps/desktop/tests/app-protocol.test.ts)覆盖清单静态允许、越界/编码拒绝、缺失脚本不回退与 API 路由；[代理测试](../../../../apps/desktop/tests/host-proxy.test.ts)用假 Host 核对会话私有、请求头过滤、请求体限制、重定向拦截、SSE 增量与取消、下载头/内容、`HOST_UNAVAILABLE` 与换代清会话；[真实 Host 代理测试](../../../../apps/desktop/tests/host-proxy-host.test.ts)覆盖仓库会话、带 CSRF 的工程创建与 SSE `ready`；[Electron 测试](../../../../apps/desktop/tests/electron-app.test.ts)在显示会话可用时验证工作台从固定来源加载、真实 API 代理、CSRF、原生 EventSource、缺失脚本拒绝、Blob 下载及取消结果、Host 意外退出保留页面草稿与换代重试；[Electron 多窗口测试](../../../../apps/desktop/tests/electron-windows.test.ts)覆盖原生建工程/打开/关闭、别名去重、跨工程路由、标题栏与菜单、主题与定位。[桌面 Host 运行时与 XDG](2026-12-19-desktop-host-runtime-and-xdg.md)负责进程、XDG 与握手，[桌面构建与 DEB](../process/2026-12-19-desktop-build-and-deb.md)负责资源清单与打包。
