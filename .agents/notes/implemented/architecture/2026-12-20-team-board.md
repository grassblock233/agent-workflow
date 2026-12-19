# Agent Note: 计划版本与团队代次分开管理

Status: implemented

## Problem

用户提出修改时还没有执行成员。用计划版本代替成员身份会让待确认的对象可被寻址，同名任务也容易在退回后继承过期的分派和消息。

## Decision

[团队任务板](../../../../packages/workflow-modules/src/team/board.ts)按运行、帧与编排节点保存设计和编排实例。审批绑定具体版本的内容摘要，提出修改复制草稿，获准才创建一代成员。任务进度只改变修订号。分派与消息各有身份，消息领取绑定调用，唤醒不改变任务依赖。

## Alternatives considered

[动态子图](../feature/2026-12-17-dynamic-agent-execution.md)允许通过图编辑调整执行路径。把每次成员收信和任务进展都变成图变更会让重放依赖图编辑顺序，也难以保持用户批准的内容固定。

## Consequences

每代保留一份任务执行状态和消息记录。宿主需要独立核实提交、回收成员，旧代未读消息不能自动转入新团队。

## Testing

[任务板测试](../../../../packages/workflow-modules/tests/board.test.ts)覆盖修改、过期确认、依赖、串行用树、修订冲突、跨代寻址和消息重放。
