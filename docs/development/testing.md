# 测试策略

本文说明测试分层、运行入口与覆盖边界。可重复的跨模块行为契约由[工作台验收场景](acceptance.md)维护，实测环境与结果记录在[测试记录](../../tests/README.md)，浏览器场景说明见[浏览器回归](../../tests/e2e/README.md)。

## 1. 分层与入口

| 层 | 位置 | 依赖与职责 |
| --- | --- | --- |
| 包内单元 | `packages/*/tests/` | 不启动浏览器；覆盖纯逻辑、存储、协议、资源、图引擎、能力与终端宿主 |
| 跨包集成 | `tests/integration/` | 临时工程、临时数据库、本机状态目录与脚本模型，验证真实服务与模块 |
| 浏览器回归 | `tests/e2e/` | 构建产物上的 Chromium 交互，覆盖布局、键盘、拖动与焦点 |
| 桌面 | `apps/desktop/tests/` 与 `npm run test:desktop` | Host、代理、窗口、托盘、通知、退出、构建清单与 DEB 元数据 |
| 真实供应商 | `tests/live/` | 需要单独启用并产生费用，不进入常规回归 |

常用命令：

```sh
npm test          # 包内、跨包与桌面单元测试
npm run check     # TypeScript 类型检查
npm run build     # 类型检查与 Web 构建
npm run verify-notes
npm run test:e2e  # 需要先构建；首次运行前安装 Chromium
```

同一行为由最直接的测试层覆盖。跨层用例保留接口接线、进程边界或浏览器交互等该层独有的断言。纯逻辑测试和 HTTP 边界测试使用注入实现，真实宿主测试负责原生进程行为。

## 2. 单元与包内覆盖

| 主题 | 入口 | 核对内容 |
| --- | --- | --- |
| 资源存储 | [DAO](../../packages/dao/tests/database.test.ts) · [项目文件](../../packages/projects/tests/project-files.test.ts) · [工程管理](../../packages/projects/tests/projects.test.ts) | 每个身份只保留当前正文与内部并发校验；旧格式不被改写；模板只影响新建工程；锁与迁移 |
| 模板加载 | [模板测试](../../packages/projects/tests/project-templates.test.ts) | 共用角色/工作流引用、模板内容隔离与非法条目跳过 |
| 图引擎 | [文本图](../../packages/workflow/tests/text-graph.test.ts) · [图](../../packages/workflow/tests/graph.test.ts) · [基础节点](../../packages/workflow/tests/base-nodes.test.ts) · [记忆](../../packages/workflow/tests/memory.test.ts) | 依赖、并发、等待、子图、反馈、取消、检查点失败与输入校验 |
| 运行时 | [Agent 辅助](../../packages/runtime/tests/agent-helpers.test.ts) · [文本运行](../../tests/integration/base-flow.test.ts) · [记忆池](../../packages/runtime/tests/memory.test.ts) | 处理器注册、Agent 调用、成员与记忆池、图编辑、模型不可用时暂停 |
| 业务模块 | [计划与消息](../../packages/workflow-modules/tests/board.test.ts) · [审查命令](../../packages/workflow-modules/tests/review-command.test.ts) | 版本、成员、依赖、原子认领、补充任务范围、释放改派、就绪提示、收件与独立验证权限 |
| 能力库 | [技能](../../packages/skill/tests/skill.test.ts) · [文件系统](../../packages/skill-filesystem/tests/filesystem.test.ts) · [MCP](../../packages/mcp-client/tests/mcp-client.test.ts) · [MCP 管理](../../packages/mcp-manager/tests/manager.test.ts) | 目录扫描、摘要、绑定、工具目录、配置写入校验与清理 |
| 终端宿主 | [终端管理](../../packages/terminal/tests/manager.test.ts) · [宿主实现](../../packages/terminal/tests/host.test.ts) | 会话归属、输入顺序、输出回滚与分片、缺口、尺寸、关闭清理；真实 PTY 与无 PTY 时的受限降级 |
| 客户端逻辑 | `packages/client/tests/` | 运行绑定与阶段判定、节点状态、问题队列与草稿、快照与导航、能力库引用、设置与桌面外壳、外观解析与启动脚本一致性、面板尺寸引擎、前端静态约定（样式入口、依赖、图标与原生控件边界） |
| 桌面主进程 | `apps/desktop/tests/` | 协议、目录、窗口、托盘、通知、退出、构建清单与原生交互 |

## 3. 跨包集成场景

| 主题 | 入口 | 核对内容 |
| --- | --- | --- |
| 资源与运行 | [工作台契约](../../tests/integration/workbench-contract.test.ts) · [工程](../../tests/integration/projects.test.ts) · [资源库](../../tests/integration/library.test.ts) | 单份定义、拒绝旧版本参数、重复启动返回原运行、归档释放、只读历史与保存为模块限制 |
| 终止、恢复与暂停 | [能力边界](../../tests/integration/capability-boundaries.test.ts) · [恢复与通知](../../tests/integration/notifications.test.ts) · [停机](../../tests/integration/shutdown.test.ts) | 系统暂停自动恢复、终止优先、通知去重、检查点失败与恢复 |
| 组合与编排 | [内联调用](../../tests/integration/calls.test.ts) · [团队](../../tests/integration/team.test.ts) · [自主协作](../../tests/integration/team-autonomy.test.ts) · [需求](../../tests/integration/text-discussion.test.ts) | 设计正文、计划修订、成员收信、重启复用、自主认领竞争、补充任务与重规划、改派核对、用户消息与调用隔离 |
| 运行流程 | [基础流程](../../tests/integration/base-flow.test.ts) · [执行](../../tests/integration/execution.test.ts) · [Agent](../../tests/integration/agent-run.test.ts) · [记忆池](../../tests/integration/memory-pools.test.ts) | 并行、等待、重试、上下文、终结正文与帧内记忆隔离 |
| 调用与模块 | [调用](../../tests/integration/calls.test.ts) | 模块与工作流调用的当前定义、端口变化、递归路径与子流程等待 |
| 移交与恢复 | [子进程中断](../../tests/fixtures/team-crash.ts) · [重启核验](../../tests/integration/team.test.ts) · [锁定与交付](../../tests/integration/team-delivery.test.ts) | 提交或合并完成后在回执入库前退出，重启核对父提交和文件。外部写入阻止接管，取消时保留现场，锁定旧树不影响已核验交付，执行中补充任务进入候选，冲突由编排器解决，出口清理中断后按凭证恢复 |
| 交付与 Git | [Git](../../tests/integration/git.test.ts) · [交付](../../tests/integration/file-delivery.test.ts) · [两轮交付](../../tests/integration/two-rounds.test.ts) | 基线、工作树、受审文件、差异、下载、显式文件写入与快进保护 |
| 终端会话 | [终端管理](../../packages/terminal/tests/manager.test.ts) · [HTTP 终端](../../packages/http/tests/terminal.test.ts) | 会话生命周期与归属、输入顺序与重复序号、事件流补读/缺口与长连接、关闭工程清理、跨工程隔离、重启后不恢复 |
| Git 清单 | [工作区](../../tests/integration/workspace.test.ts) | 工程根与子目录 Git 范围、重命名跨界、特殊路径、空/无仓库与只读 HTTP 路由 |
| 能力库 | [能力库](../../tests/integration/capabilities.test.ts) · [能力边界](../../tests/integration/capability-boundaries.test.ts) | 技能与 MCP 绑定、预检、审批、撤权、未知结果核对与引用计数 |
| 整体验收 | [验收流程](../../tests/integration/acceptance.test.ts) | 两工程隔离、无模型文本流程、模板工程资源与项目级等待只消费一次 |

## 4. 浏览器与桌面核对

MCP 测试分别观察协议响应与标准错误流。检查截断和脱敏前，等待测试服务的末条诊断到达。

浏览器回归按欢迎页、画布与提问、数字输入、统一工作台、资源与设置、Agent 角色、工程交付、团队子图、节点轮次、能力库与布局回归组织，覆盖真实构建产物上的界面交互。数字输入套件验证讨论和团队执行数字框的失焦回零及首次进入时的光标位置，也验证工具数字固定值清空后恢复、保存重开和参数校验；统一工作台套件验证画布、快照、Git 清单、底部面板与多标签；工程交付套件验证团队审批、计划版本/轮次切换与只读历史；团队子图套件验证空团队、只读限制、上次运行与草稿修改标注；节点轮次套件验证运行面板的轮次筛选、固定旧轮与重新打开时跟随最新轮；能力库套件验证问题卡分页与队列；布局回归套件核对创建模板计数行、页签与动作按钮高度、底部页签宽度、确认弹窗宽度、资源卡片页脚、模型编辑内边距、窄屏设置分类与提供商换行、Agent 编辑器窄屏画布、未初始化 Git 时窄屏动作栏与菜单，以及触屏行内操作。具体套件与运行边界见[浏览器回归](../../tests/e2e/README.md)。

`npm test` 和 `npm run test:desktop` 均不启动 Electron 窗口。桌面测试核对 Host 子进程、桥接认证、窗口路由、托盘与通知逻辑、退出协调、打包资源清单与加载/故障静态页的外观和 CSP。前端静态约定由 [frontend-conventions.test.ts](../../packages/client/tests/frontend-conventions.test.ts) 在 `npm test` 中执行，检查样式入口、依赖边界、旧原语/原生控件、图标与聊天原语组合；行为细节由对应组件与浏览器用例覆盖。真实窗口的标题栏与快捷键、多窗口切换、下载、故障恢复和退出提示需在桌面环境中手动核对。

场景编号与操作步骤以[工作台验收场景](acceptance.md)为准：资源 R、画布与恢复 C、模块 M、提问与历史 Q/H、终端与客户端 T/G/U。某次执行结论只写入[测试记录](../../tests/README.md)，不写回契约。

## 5. 边界与限制

- 离线测试使用脚本模型、临时目录与本机进程，不访问真实供应商网络；真实模型行为只在 `tests/live/` 单独验证。
- 终端宿主测试使用[隔离夹具](../../tests/fixtures/terminal.ts)，将用户目录、配置、临时文件及 Bash 历史指向各自的临时根目录。测试 Shell 启动时跳过个人启动配置。测试结束后先关闭会话再移除临时目录。
- 原生 PTY 用例在无法启动真实 PTY 时标记跳过。Bash 的信号、尺寸与后台进程断言只在 POSIX 运行，浏览器终端场景也接受降级会话。Windows 的原生交互与进程清理需在对应平台核对。
- 桌面通知点击、托盘宿主消失、强制退出等待与不同桌面环境组合需实机验证。
- 浏览器回归不承诺覆盖所有键盘组合、所有窄屏断点与系统减少动态效果设置；对应的键盘与无障碍断言保留在组件测试中。
