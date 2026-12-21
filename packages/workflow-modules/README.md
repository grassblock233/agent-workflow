---
description: "组织主持式讨论、团队编排、Git 工作树移交和独立审查。"
kind: "package-reference"
---

# @weave/workflow-modules

## 概述

[运行宿主](../runtime/README.md)提供模型调用、工具授权、等待、检查点和工作区。模块维护议题、任务、成员、候选提交与审查记录。画布数据线传递正文，受审身份由宿主核实。

## 使用本包

[Core](../core/src/templates.ts) 注册 `modules`。Runtime 通过 [executeTeam](src/team/execute.ts) 运行编排器和总结调用，通过 [executionStage 与 verifyDecision](src/team/stages.ts) 核对汇总、审查和判断。工程中的组合实例直接包含可编辑的子图。

## 模块目录

| 入口 | 输入与结果 |
| --- | --- |
| [群聊](docs/group-chat.md) | 主持人和成员可以查阅工程文件，按议题讨论后返回结论。审查团独立核对材料和要求 |
| [需求分析](docs/requirement-analysis.md) | 需求群聊澄清简报，「设计规格编写者」读取完整需求，实例返回两份原文 |
| [团队编排](docs/agent-execution.md) | 编排器依据命名输入维护[计划草稿](docs/task-planning.md)，获准后成员自行认领任务，编排器协调改派、补充任务与重规划 |
| [任务执行](docs/task-execution.md) | 汇总者整合实际结果（含执行中补充任务），独立审查者取证，判断放行后由原编排器总结 |

## 仓库和工作树

[仓库操作](src/task-execution/git.ts)记录变更意图并核验操作结果。[任务板](src/team/board.ts)分别记录推荐负责人、实际负责人、执行分派与写入权；认领只写归属，写入权在工作调用开始时按并发与租约授予。任务同时给出 `role` 与 `assignee` 时，定稿与认领都要求执行者模板满足角色限制；补充成员校验模板与有效模型，省略模型时取模板默认模型。[写入权](src/team/leases.ts)按团队代次绑定工作树与写入代次，改派、关闭或阻塞重规划前逐项核验全部在途调用并撤回旧权限；任一现场未清理时保留阻塞与隔离原因，不生成下一版计划。交接前核验提交、路径、工作区状态和前置成果。未知效果或未结进程会阻止复用与清理。编排器在批准范围内创建或调整成员时可指定模型或跟随模板，所选模型受授权列表限制；管理型模板不能成为成员。终态由 `endBoard` 关闭团队，撤回写入权并标记保留原因。用户消息通过 `POST /runs/:id/messages` 发送，成功只代表收件箱接受。仓库读取和快进应用见 [Delivery](../delivery/README.md)。

## 开发备注

[任务板测试](tests/board.test.ts)验证计划审批、修订、原子认领、角色与执行者一致性、补充任务范围与有效模型、释放改派与就绪提示。[自主协作集成](../../tests/integration/team-autonomy.test.ts)覆盖竞争认领、补充任务、重规划、改派核对、关闭检查、用户消息、失败命令回滚以及干净/脏现场的重规划清理。[执行集成](../../tests/integration/team.test.ts)使用并发屏障核对执行调度与串行交接。[两轮交付](../../tests/integration/two-rounds.test.ts)使用临时 Git 仓库核对真实失败、修复、重启、复审与应用。
