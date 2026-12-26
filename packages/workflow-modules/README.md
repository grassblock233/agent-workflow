---
description: "组织主持式讨论、团队编排、共享执行和独立审查。"
kind: "package-reference"
---

# @weave/workflow-modules

## 概述

[运行宿主](../runtime/README.md)提供模型调用、工具授权、等待、检查点和工作区。模块维护议题、成员、任务结果与审查记录。

## 使用本包

[Core](../core/src/templates.ts) 注册 `modules`。[executeTeam](src/team/execute.ts) 驱动编排、成员执行和[编排器总结](src/team/stages.ts)。独立审查取证后由判断节点放行或退回，宿主通过同一执行帧的 `exitTeams` 关闭团队。工程中的组合实例直接包含可编辑的子图。

## 模块目录

| 入口 | 输入与结果 |
| --- | --- |
| [群聊](docs/group-chat.md) | 主持人和成员可以查阅工程文件，按议题讨论后返回结论。审查团独立核对材料和要求 |
| [需求分析](docs/requirement-analysis.md) | 需求群聊澄清简报，「设计规格编写者」读取完整需求，实例返回两份原文 |
| [团队编排](docs/agent-execution.md) | 编排器依据命名输入维护[计划草稿](docs/task-planning.md)，获准后成员自行认领任务，编排器协调改派、补充任务与重规划 |
| [任务执行](docs/task-execution.md) | 成员在共享目录写入文件并报告结果，编排器总结，独立审查者取证，判断放行后拼接两份原文 |

## 共享工作区

[编排器](src/team/consult.ts)协调成员的分工和并行修改。[总结与独立审查](src/team/stages.ts)以任务报告和实际文件为依据。

[任务板](src/team/board.ts)分别记录推荐负责人、实际负责人、执行分派与结果；认领只写归属，工作调用受并发上限约束。任务同时给出 `role` 与 `assignee` 时，定稿与认领都要求执行者模板满足角色限制；补充成员校验模板与有效模型，省略模型时取模板默认模型。编排器在批准范围内创建或调整成员时可指定模型或跟随模板，所选模型受授权列表限制；管理型模板不能成为成员。终态由 `endBoard` 关闭团队，标记未完成分派的结束原因。用户消息通过 `POST /runs/:id/messages` 发送，成功只代表收件箱接受。

## 开发备注

[任务板测试](tests/board.test.ts)验证计划、修订、认领、角色和改派。[自主协作](../../tests/integration/team-autonomy.test.ts)覆盖补充任务、重规划和消息。[执行集成](../../tests/integration/team.test.ts)覆盖并行编辑、取消和恢复。
