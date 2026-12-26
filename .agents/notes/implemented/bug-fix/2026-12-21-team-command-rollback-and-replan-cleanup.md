# Agent Note: 团队运行中的命令回滚与重规划清理

Status: implemented

## Problem

团队运行期间，用户消息等命令通过 `Service.change` 在事务中修改当前运行。失败命令回滚时，原实现用 `structuredClone(job.boards)` 替换整个团队板；调度器仍持有旧的 board、team 与 assignment 引用，随后写入旧对象而持久化读取克隆，最终在总结前触发 `INVALID_OWNER`，任务结果丢失。过期的版本冲突、旧团队地址或无效消息都可能触发该路径。另一方面，阻塞后同槽重规划直接进入 `closeTeam`，遇到仍有挂起写入者的工作树便抛出 `CLEANUP_UNCONFIRMED`，即使现场干净也会让整轮失败；`quiesceTeam` 遇到首个未清理项还会提前返回，让其他在途调用继续运行。

## Decision

本文涉及的协作中的分派、目录和文件写入以[共享工作区决策](../architecture/2026-12-26-shared-workspace.md)为准。其余约束继续适用。

命令回滚保存原始对象图，通过就地恢复把 `boards`、`interactions`、`operations` 和 `shellPolicy` 还原为事务前的对象引用与内容。失败的版本冲突、旧地址或无效消息不会让正在运行的团队回调与持久化状态分叉。

[closeTeam](../../../../packages/workflow-modules/src/team/execute.ts) 在关闭成员前先对全部未结束分派执行 quiesceTeam（原 `packages/workflow-modules/src/team/leases.ts`）：逐个停止调用、核对工作树是否有未提交文件或未知操作并收回写入权。干净分派释放后进入下一版计划；任一现场存在未提交改动时清空写入权、保留租约隔离原因、把团队保持阻塞并报告「现场待核对」，不再生成下一版计划。团队收尾和阻塞重规划使用同一清理路径；结束运行时的 `endBoard` 只补充终态成员状态，不覆盖已有的隔离原因。

补充成员校验有效模型，省略 `model` 时取模板默认模型并要求落在计划已批准的模型集合内。任务同时指定 `role` 与 `assignee` 时，定稿、草稿更新和运行时资格判断都要求执行者模板满足角色限制。

## Alternatives considered

保留深拷贝回滚：实现简单，但会把原先的团队对象留在待恢复的调度回调之外，任何失败命令都可能把运行中的团队状态替换成副本；只在消息接口外先做版本预检查也不能覆盖其他失败命令。因此改为就地恢复原始对象图。

失败时直接抛出 `CLEANUP_UNCONFIRMED` 或不收回写入权：能暴露异常现场，但干净工作树也会导致整轮失败，阻塞重规划无法继续。保留未清理现场并让主流程继续又会越过隔离边界。因此把清理失败与隔离原因分开记录，全部查询完再决定是否继续。

## Consequences

回滚需要保留原始对象图的快照，内存开销略高于深拷贝；换来的确定性是并发回调始终看到同一组 board、team 与 assignment 对象。阻塞后的脏现场不会自动丢弃或覆盖未提交改动，也不会静默进入下一版计划；用户需先核对并清理现场。成功收回的干净分派可以继续同槽重规划，保持原有返回路径与重试语义。

## Testing

[团队自主协作集成](../../../../tests/integration/team-autonomy.test.ts)覆盖运行中过期版本或未知团队消息回滚、干净现场阻塞重规划、脏现场保留隔离；[任务板测试](../../../../packages/workflow-modules/tests/board.test.ts)覆盖角色与执行者一致性及补充成员的有效模型范围。相关团队机制见[团队自主认领与主画布团队子图](../architecture/2026-12-21-team-autonomy-and-subgraph.md)。
