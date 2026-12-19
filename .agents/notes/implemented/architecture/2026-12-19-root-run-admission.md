# Agent Note: 根运行统一检查仓库与绑定

Status: implemented

## Problem

工程入口和直接调用曾检查不同的运行条件。仓库与能力检查需要等待外部进程，等待期间另一窗口可能已启动相同工作流或保存新图。来源完成时创建目标运行还会绕开用户对启动时机的选择。

## Decision

Core 在租约内异步检查仓库和工程能力。SQLite 写事务复核命令回执、活动运行和资源，只有成功创建者在提交后调度。原仓库与提交保留在私有检查点。取消清单交接和完成事务内的目标创建，图内复用通过显式调用表达。

本文取代以下记录中的按模块检查 Git 和隐式交接约定，其他职责仍沿用原决定。[服务拆分](../architecture/2026-12-18-service-module-split.md)、[工作台契约](../feature/2026-12-16-workbench-contract.md)、[工作流调用](../feature/2026-12-17-modules-and-workflow-calls.md)、[运行调试](../feature/2026-12-18-run-view-debugging.md)、[运行视图](../feature/2026-12-18-run-view-followups.md)、[工程待办](../feature/2026-12-19-project-git-readiness.md)。

## Alternatives considered

只在 HTTP 检查无法覆盖直接调用。把 Git 放入写事务会拖延其他运行的持久化。断线自动重发可能重复执行已经结束的短任务。

## Consequences

纯文本工作流也要求有提交。并发预检可能重复读取仓库，失败或复用时释放多余租约。原提交不可用时暂停，等待恢复原仓库后重新核对。
