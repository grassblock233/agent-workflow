# 工程工作台验收记录

> 本文件记录各轮验收的范围、环境、结果与未验证项，属于历史记录。当前可重复的行为契约见[工作台验收场景](../docs/development/acceptance.md)，测试入口与分层见[测试策略](../docs/development/testing.md)。下文“通过”只代表对应日期与提交范围内的记录，不代表当前分支已重新验证。

## 当前验证范围（2026-12-21 团队子图与自主协作审查修复）

本轮范围：计划推荐负责人与成员自主认领、归属/执行分派/写入权分离、批准范围内补充任务与重规划、改派现场核对、收尾检查、就绪提示与消息分离、用户消息运行操作，以及主画布只读团队子图、任务、消息、依赖详情、轮次/代次选择与全览团队层。审查修复覆盖失败命令回滚、阻塞重规划清理、有效模型与角色/执行者一致性，以及团队页签/面包屑样式、反向依赖边、成员切换滚动位置、嵌套面包屑与全览返回帧。文档同步见[文档总览](../docs/README.md)，决策记录见[团队自主认领与主画布团队子图](../.agents/notes/implemented/architecture/2026-12-21-team-autonomy-and-subgraph.md)和[团队运行中的命令回滚与重规划清理](../.agents/notes/implemented/bug-fix/2026-12-21-team-command-rollback-and-replan-cleanup.md)。

| 项目 | 入口与当前状态 |
| --- | --- |
| 任务板与自主协作 | [任务板测试](../packages/workflow-modules/tests/board.test.ts)覆盖原子认领、重放、资格、补充任务范围、释放改派、就绪提示、角色与执行者一致性、补充成员有效模型范围；[自主协作集成](integration/team-autonomy.test.ts)覆盖 B01–B08、M01–M03、M05–M06，并在 B05 重规划与 M04 相关断言中核对旧代与同名新成员地址隔离，另覆盖运行中失败命令回滚、干净现场阻塞重规划与脏现场隔离；[团队集成](integration/team.test.ts)、[交付集成](integration/team-delivery.test.ts)、[两轮交付](integration/two-rounds.test.ts)迁移到协调/认领流程并保留 B09 补充任务进入候选与交付、旧代保留、重启与中断恢复 |
| 团队子图 | [团队模型测试](../packages/client/tests/teamLogic.test.ts)与[团队视图测试](../packages/client/tests/teamView.test.ts)覆盖节点复用、依赖边合并/反向/环安全、旧轮次编排器状态、成员原因隔离、重建代次工作树、轮次与代次跟随、消息/任务/依赖侧卡、消息排序、去重与成员隔离、全览团队层、预览拟派任务、回滚边路径与页签结构；[工程交付](e2e/business.ts)与[团队视图](e2e/team.ts)浏览器回归覆盖计划预览、轮次切换、历史只读、空团队、只读拖拽快捷键、上次运行与草稿修改标注 |
| 浏览器人工核对 | 全览展开团队后从父级模块面包屑返回对应帧；编辑态嵌套面包屑返回根图并恢复原选中；反向依赖边可见且可打开任务对详情；切换成员时侧卡回到顶部；实时成员侧卡与运行检查器样式一致；1024px 宽度下团队页签与选择器换行后仍可操作 |
| 文档与笔记 | `npm run verify-notes`：91 篇活动笔记的树、格式、相对链接与 45 篇归档封印通过 |
| `npm run check` | 通过（0 项 TypeScript 错误） |
| `npm run build` | 通过；Vite 仅提示既有 chunk 体积 |
| `npm test` | 723 项：718 通过、5 跳过、0 失败（Linux，Node.js 24.24.0，2026-12-21）；跳过项为未构建桌面产物时的 DEB/构建清单用例 |
| `npm run test:e2e` | 八套全部通过：`welcome.mjs`、`canvas.ts`、`studio.mjs`、`library.mjs`、`agent.ts`、`business.ts`、`team.ts`、`capabilities.ts`（构建后运行） |
| 桌面测试与安装包 | `npm run test:desktop`：108 项，103 通过、5 跳过、0 失败；本轮未改动桌面外壳，未重新运行 `desktop:build` 或 `desktop:deb` |

离线套件与浏览器套件均使用脚本模型、临时工程、临时 Git 仓库与临时数据库；真实供应商、桌面安装包与实机窗口未在本轮验证。

## 当前验证范围（2026-12-19 统一工作台重构）

本轮范围包括：业务资源单份当前定义、统一画布与侧卡四页签、底部四页签与问题卡队列、系统暂停自动恢复、设计与编排真实执行子图、终态归档释放私有材料、工程终端与只读 Git 清单，以及移除模板升级、局部重跑、独立运行页、手动暂停/继续和资源版本操作。文档与决策笔记同步见[文档总览](../docs/README.md)。

旧 `rerun.test.ts`、`template-upgrade.test.ts`、`baseline-recovery.test.ts` 与旧格式 `tests/fixtures/baseline/` 样本已随对应能力退出，不再属于当前回归；旧格式历史记录只在本页保留，不作为当前契约。

| 项目 | 入口与当前状态 |
| --- | --- |
| 资源与只读历史 | [工作台契约](integration/workbench-contract.test.ts)覆盖单份定义、拒绝旧版本、重复启动返回原运行、终态归档释放与只读历史 |
| 真实子图 | 模块子图测试（历史版本）覆盖设计/编排真实子帧、正式提交、失败路径、恢复与内部阶段不可导入 |
| 工程终端 | [终端管理](../packages/terminal/tests/manager.test.ts) · [终端宿主](../packages/terminal/tests/host.test.ts) · [HTTP 终端](../packages/http/tests/terminal.test.ts)覆盖归属、输入顺序、回滚缺口、尺寸、关闭清理、会话隔离与重启后不恢复 |
| Git 清单 | [工作区](integration/workspace.test.ts)覆盖工程根与子目录范围、跨界重命名、特殊路径、空/无仓库与 HTTP 路由 |
| 文档与笔记 | `npm run verify-notes` 通过：67 篇活动笔记的树、格式、相对链接与 45 篇归档封印；文档相对链接与锚点已按当前文件核对 |
| `npm run check` | 通过（0 项 TypeScript 错误） |
| `npm test` | 674 项：673 通过、1 跳过、0 失败（Linux，Node.js 24.24.0，2026-12-19） |
| `npm run test:e2e` | 六套全部通过：`welcome.mjs`、`studio.mjs`、`library.mjs`、`agent.ts`、`business.ts`、`capabilities.ts`（构建后运行） |
| 桌面实机与安装包 | `npm run test:desktop`、`desktop:build`、`desktop:deb` 的实机项与 Electron 显示环境相关，未在本条重新记录；未执行或条件不足的项不记作通过 |

离线套件与浏览器套件均使用脚本模型、临时工程与临时数据库；真实供应商、桌面安装包与实机托盘/通知/终端原生进程组合仍需单独验证，未验证项不作为通过。

## 历史验收记录（2026-12-18 至 2026-12-19 初）

2026-12-18，审查范围为 53163d8 至 1e0d21f（含首尾，共 27 个提交）和本次工作区修改。依据为 00 总览、01–12 任务清单及 13 交接文档。结论为部分满足。下表区分内置浏览器实测、固定响应的 Chromium 回归和离线断言，未覆盖的场景不计为通过。

## 1. 逐项结论

| 任务 | 验证与证据 | 缺口或边界 |
| --- | --- | --- |
| 01 工程与本地数据 | [目录测试](../packages/core/tests/projects.test.ts)覆盖别名、冲突、复制、只读目标和回滚。[双工程验收](integration/acceptance.test.ts)覆盖隔离与迁移。空库打开真实工程显示缺凭据，仍能读取交付 | 模拟新环境使用同机新数据库。未物理断电或跨机器迁移 Git 对象 |
| 02 欢迎页与模板 | [欢迎页](e2e/welcome.mjs)与内置浏览器验证创建、最近记录、模板副本、重开。软件开发模板实际完成自动交接 | 失效路径的所有操作分支未逐个实测 |
| 03 多标签 | [工作台](e2e/studio.mjs)验证草稿、视口、撤销、关闭与折叠。内置浏览器检查 1366×768 深色与 1920×1080 浅色，页面宽度未溢出 | 冲突支持重载或另存。双页冲突另存已覆盖，键盘操作未全部复测 |
| 04 资源库 | [模型与角色](integration/library.test.ts)覆盖凭据、发布、版本与替换删除。真实默认模型连接复测成功 | [工程库](../packages/client/src/api/library.ts)提供角色全局发布。模块缺少对应的全局发布、跨工程导入及替换删除流程。缺失依赖需分别修复 |
| 05 画布与端口 | 浏览器验证添加、连线、键盘删除、保存重开。自动回归覆盖工具栏、拖线与撤销 | 没有持久节点分组。Model、Tool、Agent 缺少可直接接线的资源节点。全部端口变更的影响预览未证实 |
| 06 基础流程 | [文本图](../packages/workflow/tests/text-graph.test.ts)、[运行输入](integration/base-flow.test.ts)及甲乙两次实测。重启待办恢复另有离线断言 | 文件边界、反馈上限和二元分支主要由离线用例覆盖 |
| 07 Agent | [角色回归](e2e/agent.ts)验证复制、保存、重开和命名输出连线。[运行集成](integration/agent-run.test.ts)验证输出映射与缺项 | 角色编辑使用表单，未实现与工作流相同的组合画布 |
| 08 上下文 | 旧版 `integration/contexts.test.ts`覆盖三种权限、并行同名子图池隔离、持久化、压缩失败、冲突和注入 | 多池顺序不能手动调整。容量告警后需显式压缩。真实供应商下的多池协作和手动压缩未走通全程 |
| 09 模块与调用 | [模块端口](../packages/client/tests/module.test.ts)及[调用](integration/calls.test.ts)覆盖数据边、版本、递归、局部池与取消。真实子图另存后模块库可见 | 缺模块试运行、双击实例进入模块图、逐边升级定位。另存不能自动将全部临时常量参数化 |
| 10 群聊与动态执行 | 实测群聊、成员分派与回收结果、预览审批、另存。管理与图编辑测试（历史版本）验证权限、非法图回滚和追加节点 | 分派为等待式，当前管理者无法在同一次等待中停止成员。真实模型未执行运行中改线和非法循环 |
| 11 调试与交付 | 实测暂停回答、改选上游重跑、Shell 同意与拒绝、差异、下载、文件历史。旧局部重跑用例与[轨迹](../packages/client/tests/runLogic.test.ts)覆盖负例和 650 条分页 | 重跑限根帧。未在内置浏览器制造超 500 条轨迹、网络丢包和未知写入 |
| 12 整体验收 | 空白文本和软件开发模板分别运行。临时仓库真实交付与[审批回归](e2e/business.ts)覆盖快进保护、取消和确认 | 空白图未手搭完整需求至交付流程与模板逐项对照。实测返工为计划修订，独立审查退回由离线测试覆盖。保存和执行中断以故障测试为主 |

## 2. 内置浏览器实测

测试目录位于用户指定的 test 目录下，各工程使用独立子目录。服务读取临时环境密钥，真实调用可能产生费用。测试没有向仓库写入凭据。运行号取前八位。

- audit-draft 的主流程 v2 依次输出“你好，甲！”（f6a2fa7f）与“你好，乙！”（08d7be02）。从结果节点改选模板重跑（455153e8），历史显示三次完成。关闭写入授权后刷新仍为只读。
- audit-chat 的群聊 27733fff 经过三轮讨论，交付标题“今日三件事”。短连接测试曾返回 PROVIDER_ERROR，调整请求上限后复测成功，首次失败的供应商原因无法确定。
- audit-blank 使用动态执行模板。374fb509 反复提交无效图，最终 MISSING_SUMMARY。加入最小图示例后，同一任务 6084535f 创建只读成员、交付任务文档、等待人工批准并完成。子图另存为“标题传递”。
- audit-git 的分析 730d4c5b 交接到执行 899c189a。服务重启后仍能处理基线待办，暂停时回答，继续后修订计划 v1 并批准 v2。逐条审核 Shell，拒绝涉及父目录的额外请求。独立审查通过。下载 ZIP 内 title.txt 等于“今日三件事”的 15 字节 UTF-8 编码，无尾换行。受审提交 e4ef822e479d 仅新增该文件，当前分支保持 9be4a50fccfd。
- 空数据库且不提供模型密钥时重开 audit-git，历史列出两次完成。修复文件页等待实时连接的问题后可查看差异和下载入口，删除禁用。真实工程未执行快进，确认快进使用独立的临时仓库回归。

## 3. 验证与维护

Node.js 24.24.0。清理前 307 项，清理后 npm test 290 项全部通过。删除旧路由脚本、旧全局轨迹回退及重复文案和参数断言。保留运行、权限、数据隔离、持久化、恢复及交付保护测试。

npm run check、npm run build、npm run verify-notes 与 [npm run test:e2e 的五套回归](e2e/README.md)通过。Vite 提示主包和 ELK 分块超过 500 kB。长期验收条件见[测试策略](../docs/development/testing.md)，真实供应商脚本见[单独运行说明](live/README.md)。

## 4. Core 拆分基线

2026-12-18 在提交 `e59dfbbf5944a9f6ee9a1b4b97fba1eee63d6345` 上建立 Core 拆分的回归基线。基线没有既有失败，验证结果如下。

| 项目 | 结果 |
| --- | --- |
| 环境 | Linux，Node.js 24.24.0，npm 11.21.3 |
| `npm run check` | 通过 |
| `npm test` | 277 项全部通过，无跳过 |
| `npm run verify-notes` | 37 篇决策笔记与 45 篇归档校验通过 |
| `npm run build` | 通过；Vite 提示主包与 ELK 分块超过 500 kB |
| `npm run test:e2e` | 欢迎页、工程工作台、资源与设置、Agent 角色库、工程交付五套通过 |

旧版基线样本由该提交的实现生成并冻结，记录两个版本的角色、工程模块与工作流、一次已完成运行、一条等待回答的运行、一个旧版命令回执和丢通知副本；旧恢复回归复制样本到临时目录验证同机恢复、只读历史、回执重放与丢通知续跑，供后续阶段做跨版本演练。该格式与当前单份资源及公开镜像不兼容，后续单份资源格式下的归档与恢复由[工作台契约](integration/workbench-contract.test.ts)与[工作台验收场景](../docs/development/acceptance.md)覆盖。[包边界测试](integration/package-boundaries.test.ts)解析工作区源码与清单，检查公开入口、依赖声明、值依赖环和含类型依赖环，并随拆包阶段启用对应方向规则。

## 5. Core 拆分阶段记录

| 批次 | 范围 | 结果 |
| --- | --- | --- |
| P1 | 新增 `@weave/contracts`；Core 原入口转发类型并保留四个格式常量的值导出；客户端改用 Contracts 导入类型 | `npm run check` 通过；`npm test` 292 项通过；`npm run verify-notes` 通过；`npm run build` 通过；五套浏览器回归通过。旧 `@weave/core/public` 与根入口常量仍可用，基线样本恢复通过，客户端产物未包含 Core、Express、SQLite 或文件系统实现 |
| P2 | 工程文件、模板、本机状态、格式常量与 `Projects` 类迁入 `@weave/projects`；依赖收窄为 DAO、Workflow、Contracts、Agent Node 与注入接口；Core 统一运行快照、轨迹与删除 | `npm run check` 通过；`npm test` 333 项通过（含项目包 41 项）；`npm run verify-notes` 通过；`npm run build` 通过；五套浏览器回归通过。旧工程样本恢复、目录迁移、回执重放与只读历史通过 |
| P3 | HTTP 路由与 SSE 传输迁入 `@weave/http`；Core 负责旧版命令分派、查询、错误分类与事件源并移除 Express 依赖；Server、集成与 E2E 改用新入口 | `npm run check` 通过；`npm test` 335 项通过；`npm run verify-notes` 通过；`npm run build` 通过；五套浏览器回归通过。Core 可在无 Express 下创建与运行，SSE 补读、背压与命令回执重放通过 |
| P4a/b | 新增 `@weave/runtime`，迁入节点处理器、Agent 调用宿主、成员与记忆池、图编辑、工具目录与运行投影；`Config` 收窄为工作区/供应商/凭据/通知接口；Core 经包入口与 `/host` 导入 | `npm run check` 通过；`npm test` 335 项通过；`npm run verify-notes` 41 篇通过；`npm run build` 通过；五套浏览器回归通过。Runtime 包内测试不依赖 Core，P4 依赖规则生效 |
| P4c（查询与重跑） | `Service` 拆出 `providers.ts`、`queries.ts` 与 `runs/rerun.ts`，公开方法改为薄委托；重跑规划只接收工作区、版本、描述与记录校验依赖 | `npm run check` 通过；`npm test` 335 项通过；`npm run verify-notes` 42 篇通过；供应商分类、提示词预览、快照/轨迹与重跑预览/执行行为保持不变 |
| P4c（启动与命令） | `Service` 拆出 `runs/start.ts`、`runs/handoff.ts` 与 `commands.ts`；启动绑定、规格解析、自动交接、暂停/继续/取消、Shell 策略、交互回答与补证改为窄依赖委托；调度与恢复状态仍由 Service 单一持有 | `npm run check` 通过；`npm test` 335 项通过；`npm run verify-notes` 42 篇通过；启动、交接保存点、审批、补证与重跑行为保持不变 |
| P4c（持久化与恢复） | `Service` 拆出 `runs/persistence.ts` 与 `runs/recovery.ts`；检查点提交与提交后事件/镜像、恢复与后台 Shell 核验改为窄依赖委托；调度队列与状态仍由 Service 单一持有 | `npm run check` 通过；`npm test` 335 项通过；`npm run verify-notes` 42 篇通过；检查点失败、交接保存点、恢复、镜像失败与关闭行为保持不变 |
| P5 | 交付模块先移入 `packages/core/src/delivery/` 并解除对 `Job`/`Library` 的访问，再按四项条件评审并提取为 `@weave/delivery`；Core 注入数据库、当前工作区、受审结果与导出通知，`Documents.register` 接收显式工作区/运行/文档值 | `npm run check` 通过；`npm test` 340 项通过（含交付包 5 项）；`npm run verify-notes` 43 篇通过；`npm run build` 通过；五套浏览器回归通过。交付包测试脱离 Service 运行，P5 依赖规则生效，交付入口与 Git 快进约束保持不变 |

### 回退与跨版本演练

在临时目录用当轮实现创建含已完成运行与等待用户回答运行的项目，另存数据库与本机状态副本，再由基线提交 `e59dfbb` 的隔离检出执行 `recover()` 并读取两份快照。基线代码读到的已完成运行状态、版本与输出（`你好，回退！`），以及等待运行的 `waiting` 状态、版本、待办 ID 与修订号，均与当轮实现一致。批次按功能拆分提交，可按逆序 `git revert` 回退；回退保留其他人的工作与现有数据副本，不重建工程、不重写 Git 历史。

## 6. 需求、能力库与桌面版验收

2026-12-19，审查范围为 `dd1e930` 之后至本次提交，以及本验收记录修改。覆盖工作流变更计划 A–E、技能与 MCP 能力库、模板升级和桌面版 T01–T09；未执行项保留为未验证，不以离线夹具结果替代实机结论。

| 项目 | 结果 |
| --- | --- |
| 环境 | Linux x86_64，Node.js 24.24.0，Electron 45.8.2，内置 Node SQLite 3.54.1，npm 锁文件安装 |
| `npm run check` | 通过 |
| `npm run build` | 通过；Vite 仅提示既有 chunk 体积 |
| `npm test` | 624 项全部通过，无跳过；含模板升级、能力库、运行镜像（含审批交互）、技能引用固定版本、必需技能禁用暂停（含尚未创建实例的等待运行）、图编辑/生成图能力边界、未知 MCP 结果、工作流旧批准与模块边界、桌面主进程与 Electron 用例 |
| `npm run test:desktop` | 114 项全部通过；当前显示会话下 Electron 用例实际执行 |
| `npm run test:e2e` | 6 套全部通过：欢迎页、工作台、资源与设置、Agent 角色、工程交付、能力库 W01–W03 |
| `npm run desktop:build` | 通过；随包 67 个资源，含 templates/projects/legacy 与完整 Web 构建 |
| `npm run desktop:deb` | 通过；生成 `release/desktop/weave-desktop_1.0.0_amd64.deb`，大小 103586636 字节，SHA-256 `d5e2420cfbbc15778f792d8fb96db9b5ba6f7086cfe09efecb7e82b6ff9a30b6` |
| `npm run desktop:p0a` | 通过；解包程序内 Node 模式、SQLite 建表/事务/重开、模板读取、Host 启动与同库重开 |
| `npm run verify-notes` | 62 篇笔记树/格式/相对链接与 45 篇归档校验通过 |

浏览器验收新增[能力库 W01–W03](e2e/capabilities.ts)，覆盖技能创建/编辑/摘要冲突/导入预览/同名来源/引用/禁用删除影响/SSE 重连，MCP 草稿探测/启停/绑定/授权/审批前计数/撤权拒绝/SSE 重连，角色能力配置与预览首轮工具一致性、运行表单手动技能、运行能力区与断线补读。桌面 Electron 用例覆盖固定来源与真实 API 代理、原生 EventSource、Blob/附件下载、Host 换代与恢复、统一退出风险/取消/确认、关闭按托盘可用性隐藏或最小化、原生目录、标题栏菜单与快捷键、多窗口去重与跨工程路由。工程运行镜像测试覆盖技能正文、MCP 原始参数/结果与审批交互参数不写入 `.weave/runs`；技能引用检查覆盖工作流固定的旧全局/内置角色版本；必需技能禁用会暂停活动运行并拒绝恢复（包括尚未创建受影响实例的等待运行），修复后旧实例沿用运行快照。模板升级测试覆盖旧 v1 工程升级、自定义提示词保留、缺失/新增资源和幂等。

未在本轮验证的环境项：真实 `dpkg -i` 安装、应用菜单启动与卸载保留数据；真实系统托盘宿主消失、系统通知原生点击与不同桌面环境/X11/Wayland 组合；默认 SUID 沙箱下的真实窗口启动（窗口冒烟由 Playwright Electron 启动器承担）；真实模型供应商与外部网络/凭据下的完整需求分析、Streamable HTTP MCP 服务与 OAuth；外接显示器热插拔；强制退出后的子进程清理实机演练。上述边界由单元/集成测试或注入夹具覆盖的部分已在对应决策笔记与测试策略中注明，未验证项不作为通过。
