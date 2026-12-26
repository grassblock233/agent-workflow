# Agent Note: 手动暂停独立于系统恢复

Status: implemented

## Problem

用户在执行中暂停后仍可能提交答案或修复凭据。若系统只看最后一个原因，凭据恢复就会唤醒用户想保持静止的运行。后台进程只有启动记录时直接失败还会作废其他待答交互。

## Decision

根运行分别保存人工保持与暂停原因集合。稳定暂停前停止新派发，允许在途步骤提交。恢复时兼容旧 reason。版本检查、继续条件复核与解除保持位于同一写事务，回滚同时恢复内存字段。工程运行在取得运行租约前拒绝手动暂停和继续，避免直接调用接口绕过启动恢复。暂停时的答案保留在原交互上。模型请求中断仍走既有待办，判断请求失败保留槽位等待明确继续。后台启动成功但缺少退出凭证的运行保留为暂停，允许核对和终止，禁止重放。

[统一画布](../architecture/2026-12-19-unified-workbench.md)、[工作台入口](2026-12-17-studio-workbench.md)和[运行调试](2026-12-18-run-view-debugging.md)的运行控制范围由本文修订，历史快照仍只读。[能力授权](../architecture/2026-12-19-capability-authorization-and-recovery.md)的自动恢复受人工保持约束。[图调度](../architecture/2026-12-16-graph-scheduling.md)、[检查点事务](../architecture/2026-12-16-checkpoint-transactions.md)和[工具恢复](../architecture/2026-12-16-tool-resumption.md)继续负责调度、事务和操作证据。其他命中的工程、团队、展示和交付记录不决定根运行暂停权限。

## Alternatives considered

- 复用单一 reason 无需新增字段，但并行故障会覆盖彼此，也无法表达用户要求保持暂停。
- 收到暂停立即中断整个调度轮次能缩短等待，却会触发取消路径，丢失在途回复，并使已发起的外部操作需要额外核对。

## Consequences

[失败节点重试](2026-12-26-node-retry.md)单独记录失败阻塞。人工保持期间授权重试只登记尝试。

用户可以在暂停期间处理问题，服务重启不抢先派发。普通暂停可能等待长命令结束，缺失退出凭证会持续占用运行名额和工程租约。终止按原清理规则执行，未核对操作仍限制删除。强制打断、模型切换和运行图编辑不属于该控制契约。

## Testing

[关闭与重启](../../../../tests/integration/shutdown.test.ts)验证回答消费和后台凭证，[工作台契约](../../../../tests/integration/workbench-contract.test.ts)对照纯系统暂停与人工保持，[判断节点](../../../../tests/integration/judge.test.ts)验证在途收尾和失败续跑。
