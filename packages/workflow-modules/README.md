---
description: "提供主持式讨论、群聊、需求审查、规格发布、任务编排、动态 Agent 执行与 Git 执行模块。"
kind: "package-reference"
---

# @weave/workflow-modules

## 概述

[汇总和独立审查](src/team/stages.ts)核对候选来源、设计输入与工具证据。输出仍为正文，受审标记单独保存在运行记录中。

[团队执行](src/team/execute.ts)从获准任务板选择可派任务。等待中的成员保留分派并让出并发名额。草稿支持更换角色、撤回成员与删除任务。成员用 `submit_task_result` 声明实际变更路径，宿主在[移交工作树](src/team/leases.ts)前核验提交。无变更传空数组。

[需求分析工程](../../templates/workflows/requirement-analysis/text.json)把需求群聊和设计 Agent 组成一个可编辑实例。正文输出、额外审查和退回示例见[需求分析说明](docs/requirement-analysis.md)。

本包为 [Workflow](../workflow/README.md) 提供讨论、群聊、需求审查、设计编写、任务编排、动态 Agent 执行、Git 基线和执行交付等业务模块。图中保存模块名称和公开配置，节点按当前模块定义解析。角色实例、成员作用域、工作树及交互等待由运行时管理。

## 目录

- [使用本包](#使用本包)
- [模块目录](#模块目录)
- [理解实现](#理解实现)
- [仓库和工作树](#仓库和工作树)
- [任务执行与独立审查](#任务执行与独立审查)
- [模型调用注意事项](#模型调用注意事项)
- [开发备注](#开发备注)

## 使用本包

从仓库根目录启动 [Core](../core/README.md) 时指定模板目录，即可安装内置角色和工作流，并注册业务处理器。已有同名资源会保留。未安装业务模板时，图引擎仍可独立使用。

```ts
import { resolve } from 'node:path';
import { Service } from '@weave/core';

const service = new Service({ templates: resolve('templates') });
// 使用完服务后释放存储与运行资源。
await service.close();
```

[群聊模板](../../templates/workflows/group-chat/workflow.json)以讨论目标和可选材料为输入，交付公开记录与结论。[动态执行模板](../../templates/workflows/agent-execution/workflow.json)接收任务与可选上下文，由编排 Agent 组建成员并交付任务文档、总结和可执行子图，经确认后执行。[需求模板](../../templates/workflows/requirement-analysis/workflow.json)以非空 `brief` 为输入，交付获准的 `requirement` 和 `design`。[执行模板](../../templates/workflows/task-execution/workflow.json)接收当前工作区的固定设计引用，依次核对 Git 基线、编排任务、执行并审查。`base` 和 `plan` 由前置模块生成。

## 模块目录

| 模块 | 输入 | 输出 | 关键状态 |
| --- | --- | --- | --- |
| [multi-agent-debate](docs/multi-agent-debate.md) | `goal: String`、`material: JSON?` | `discussion: JSON` | 议题、成员、发言游标和裁决 |
| [group-chat](docs/group-chat.md) | `goal: String`、`material: JSON?` | `record: JSON`、`conclusion: JSON` | 预置议题、成员、发言、轮次和用户决定 |
| [agent-execution](docs/agent-execution.md) | `task: String`、`context: JSON?`、`graph: Subgraph?` | `delivery: JSON` | 编排交付、执行预览、成员作用域、执行子图与图编辑历史 |
| [requirement-analysis](docs/requirement-analysis.md) | `brief: String` | `requirement: RequirementSpec` | 需求主持人、待审版本、澄清记录和退回次数 |
| [design-spec](docs/spec.md) | `requirement: RequirementSpec` | `design: DesignSpec` | 需求校验、设计编写与正式交付；章节、验收条件和需求引用 |
| [git-baseline](docs/task-execution.md#基线和工作树归属) | `design: DesignSpec` | `base: RepositoryBase`、`design: DesignSpec` | 工作区、仓库公共目录和固定提交 |
| [task-planning](docs/task-planning.md) | `design: DesignSpec`、`reason: JSON?` | `plan: TaskPlan` | 准备材料与正式计划核验；当前草稿、版本、修订原因、计划问题与决定 |
| [task-execution](docs/task-execution.md) | `design: DesignSpec`、`base: RepositoryBase`、`plan: TaskPlan` | `delivery: JSON` | 每轮确认、任务、工作树、提交及审查证据 |

## 理解实现

[任务板](src/team/board.ts)维护不可变计划预览、任务修订、团队代次与收件箱。确认与分派条件见[模块说明](../../docs/backend/modules.md#12-编排任务板)。

[包入口](src/index.ts)导出 `modules(runtime)`、`records` 和 `stages(runtime)`。`modules()` 提供公开端口、表单和内部实现描述，执行时须绑定 [ModuleRuntime](src/shared/index.ts)。`records` 提供记录端口检查，发布和执行前还要核验具体引用、依赖和权限。`stages` 为任务、设计和编排子图提供内部阶段处理器，不能作为公开节点导入。

处理器通过 `slot.state` 保存可序列化的继续位置。宿主按调用绑定角色、工具、交互和工作区，登记公开事件、文档与外部操作。密钥、进程句柄和 Promise 留在进程内。角色归属当前模块，同一实例串行调用。恢复时沿用已登记的实例、工具键和等待位置。

<details>
<summary>讨论、需求、规格和编排的实现入口</summary>

### 讨论与实例

[主持人](src/multi-agent-debate/index.ts)可预置议题，并按 `host` 规则逐一点名或按 `round` 规则让当前全部成员依次发言。`members`、`topics`（群聊模块为 `maxTopics`）、`rounds` 分别限制成员数、议题数和每题轮次，默认值为 8、20、12。仅非空的正式发言计轮，`round` 规则下完整一轮才计一轮。末轮仍有分歧时，裁决默认绑定具体议题、版本和轮次，也可由配置关闭并直接采用主持人结论。[点名恢复示例](docs/multi-agent-debate.md#点名后的恢复与公开展示)说明如何避免重复发言。

[群聊模块](src/group-chat/index.ts)复用同一套讨论逻辑，把讨论结果投影为公开的 `record` 和交付用的 `conclusion`，不发布规格或创建 Git 工作树。预置议题、两种发言规则和裁决开关见[群聊说明](docs/group-chat.md)。

### 动态 Agent 执行

[Agent 执行模块](src/agent-execution/index.ts)在编排阶段以 `module:<节点槽 ID>` 作用域运行编排 Agent，通过 `deliver_task_document` 与 `deliver_execution_plan` 收集任务文档、总结和可执行子图；模块校验子图后生成执行前预览，经 `execution_preview` 交互确认再展开执行帧。成员管理工具由运行时按 `agentManage` 绑定到当前帧或模块作用域，图编辑工具按 `graphEdit` 绑定到当前子图；管理限制、嵌套深度、模型与工具约束由 [Runtime](../runtime/README.md)实现。子帧完成后交付任务文档、总结、最终图、出口结果、成员视图、全部作用域与图变更记录；`GET/POST` 运行接口之外，本机未结束运行可通过 `POST /projects/:id/runs/:runId/save-module` 把根图或节点槽子帧另存为工程模块，终态与镜像只读。详见[Agent 执行说明](docs/agent-execution.md)。

### 需求和设计

[需求分析](src/requirement-analysis/index.ts) 持有需求主持人。每轮讨论前先记录澄清阶段，信息不足时通过 `ask_user` 提问并等待回答；议程创建要求本轮已确认充分。每轮审查获得自己的角色和上下文，只接收明确交付的简报、决定和待审版本。退回会复制草稿，原主持人重新进入澄清阶段并开启新调用。默认每三次退回询问用户，任何未解决问题都不能通过。`design-spec` 由[设计子图](docs/requirement-analysis.md#从审查退回到交付)展开固定阶段：校验获准需求、由独立 `author` 角色编写、按原需求校验并交付设计；无效需求不启动编写者，未正式提交的设计不能凭聊天正文交付。

[规格工具](src/shared/spec.ts)将章节绑定到同次响应的正文。需求条目引用章节，验收条件引用需求。程序维护标识和顺序，发布前检查正文、引用及覆盖。外部导入创建独立设计，内部需求引用为空。详见[规格版本与 Markdown 交付](docs/spec.md)。

### 规格目录与冲突处理

[导出函数](src/shared/export.ts)与 [Delivery](../delivery/README.md) 配合，在工作区 `.weave/specs/001-标题/` 下生成 `requirement.md`、`design.md` 和 `task.md`。执行和恢复都读取内部版本。修改导出文件不改变任务依赖或验收条件。

标准路径绑定目标代次和上次成功写入的摘要。写入前持有路径锁，先登记预期内容与原摘要。重开后若实际内容等于预期，直接登记成功。冲突时可选保留、覆盖或另存。覆盖再次核对用户决定时的内容，旧代次仅可另存。导出不会更改 `.gitignore` 或提交文件。

### 编排协作

[编排器](src/task-planning/index.ts)逐项维护草稿与验证方式，拒绝缺少逐条验证映射的结构化计划。`ask_plan_question` 记录业务问题、影响与可选方案并等待用户回答，未回答时 `finalize_plan` 拒绝发布；回答作为带版本的决定随计划保存并在后续重编排中沿用。`finalize_plan` 检查依赖、角色、验收覆盖和每条条件的验证方式，普通错误返回可修正的草稿问题。`task-planning` 展开[编排子图](docs/task-planning.md#编排子图)：准备材料、编排 Agent 和独立核验正式计划。计划获准后，`toGraph` 为每个任务生成准备、执行和收集节点，前置成果通过命名端口交付，任务执行图由执行模块单独启动。参见[展开图](docs/task-planning.md#一轮实际展开的任务图)。

</details>

## 仓库和工作树

[Git 适配器](src/task-execution/git.ts) 只接受工作区根仓库，固定实际 Git 公共目录与基线 SHA。每棵工作树带有运行、计划、版本和任务标识。默认在 `~/.codex/worktrees/<名称>/<仓库>` 下创建，使用 `codex/` 分支。宿主可设置专用临时根。测试全程使用临时仓库和独立的临时根。

创建、合并、收集和移除通过 `journal` 先保存意图。对已记录的意图只核对现场。未知结果保留证据和现场。合并先剔除已被其他提交包含的祖先，按调用方提供的稳定拓扑次序整合。冲突保留路径与 MERGE_HEAD。收集只暂存执行者列明的实际变更，并核对分支、起点、提交父关系和最终工作区。

回收前再次检查路径、注册关系、锁、HEAD、独立交付引用和祖先。进程未确认、目录中尚有未跟踪或忽略的文件、存在子模块等情形都会保留现场。普通回收只调用 Git 的非强制移除。参见[真实仓库测试](../../tests/integration/git.test.ts)。

### 中断后的 Git 核验

`inspectGit(intent, workspace)` 只读取既有工作树和提交。快进要求结果为指定输入，普通合并校验两个直接父提交的顺序。收集核对起点、提交说明、实际差异与声明路径。回收中断时检查目录与登记均已消失、交付分支仍指向受审提交且包含原成果。未决写入、进程和其他 Git 操作阻止对应目录的回收。交付结果保留前轮未清理路径。

## 任务执行与独立审查

仓库检查先于编排。缺少仓库或提交时，可通过[仓库接口](../../docs/backend/api.md#10-仓库和受审文件)分别确认初始化和首次提交，也可自行处理后重查。有未提交改动时可选择现有 HEAD、自行整理后重查或取消。`confirm: false` 仅关闭逐版计划确认。任务子图的 `concurrency` 默认值为 4，仍受根运行并发限制。

- 执行 Agent 绑定独立目录与实例。通过 `list_evidence` 查看成功的文件访问和已确认的前台命令，`submit_task_result` 逐条引用本调用的证据并列明全部实际变更。收集器核验工作树状态及提交。无修改记录受检 SHA。提交任务结果或阻塞后不再接受新的写入。
- 任务结果与审查报告逐项记录条件 ID、验证动作、预期结果、实际结果、本次证据引用和被验证的提交。目录枚举只能定位文件，行为条件须提供计划声明的命令结果，失败命令只用于解释失败，待确认项不能通过。`report_blocker` 登记原因、受影响任务、进展和证据。业务阻塞冻结当前子图，独立且已启动的任务可完成收集。遇到待答时用户可等待或取消这些任务。重编排使用新实例并保留旧图，旧待办不能再驱动执行。复用需要显式提供 `reuse`，核验来源版本、交付物、验收条件、证据、实际依赖和提交。
- 汇总角色处理前置或汇总冲突并调用 `submit_integration`。独立审查者查看候选 SHA，调用 `report_issue`、`submit_review`。只有在当前候选上逐项核验通过、无阻塞且分支仍指向受审 SHA 才能交付。返回的 `delivery` 包含独立分支、固定提交、逐任务检查、计划、审查和保留路径。宿主不向远端发送变更。交付后的[文件读取和快进](../delivery/README.md)由 Delivery 处理。
- 阻塞和审查退回共用 `repairs` 次自动重编排，默认 3。额度耗尽时每次同意只增加一次。用户在确认前要求修改会派生新版本，保留旧版并重新申请批准，不扣修复额度。

## 模型调用注意事项

模块工具的可见声明和共享指导由所属模块维护。工作台工具库读取静态契约，业务请求仍根据当轮实际挂载的工具渲染指导。动态执行模块拒绝由模型生成的记忆授权边。

选择能够在单次响应中同时返回普通正文和原生工具调用的模型。章节正文写在调用之前，参数只传标题与顺序等元数据。空正文返回 `EMPTY_SECTION_BODY`，多项竞争正文返回 `AMBIGUOUS_SECTION_BODY`。错误通过原调用回填，下一步仍由角色决定。成功发布的章节不会被重复调用覆盖。真实测试的费用与范围见[供应商实测](../../tests/live/README.md)。

## 开发备注

在仓库根目录运行以下命令。测试使用临时工作区、实际 Git 仓库、SQLite 和固定模型响应。

```sh
node --import tsx --test tests/integration/{public-speech,group-chat,requirements,documents,planner,git,execution}.test.ts
```

[群聊测试](../../tests/integration/group-chat.test.ts)覆盖预置议题、两种发言规则、轮次上限裁决、关闭裁决和重启恢复。[需求恢复](../../tests/integration/requirements.test.ts)覆盖点名、正文和修订中断。[编排测试](../../tests/integration/planner.test.ts)检查任务依赖与发布。[执行测试](../../tests/integration/execution.test.ts)覆盖独立启动、旧审批、手改任务文件、过期证据、审查一致性、冻结恢复和成果复用。

[两轮交付测试](../../tests/integration/two-rounds.test.ts)使用实际 Git 和前台 Node 测试。命令、证据与权限见[独立审查](../../docs/backend/modules.md#13-汇总和独立审查)。
