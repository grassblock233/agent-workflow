# Agent Note: 区分 Shell 启动失败与退出凭证缺失

Status: implemented

## Problem

Windows 的 PowerShell 包装会放大命令行长度。保存执行意图后，过长参数可能让 spawn 同步抛错，通用派发器随即等待一个未启动进程的退出记录。反复提交备注无法提供记录。

## Decision

Shell 工具在启动边界把同步异常转换为 SPAWN_FAILED，沿用未执行的结算路径。拿到子进程后的异常仍按原规则核对。旧待办中用户明确确认进程未启动或已结束后，可按 SHELL_RESULT_UNKNOWN 返回工具错误，记录 partial，保留原意图且不伪造退出码。新待办按[人工决定](../feature/2026-12-26-agent-reconciliation.md)分别返回跳过与重试。

## Alternatives considered

重放命令可以重新取得结果，却可能重复写入。把缺少记录一律当作未执行也会掩盖已生效的操作。沿用[进程归属](../architecture/2026-12-16-process-ownership.md)对后台进程与清理未确认状态的约束，只允许用户对缺少退出记录的前台调用作出选择。

## Consequences

Agent 可检查现场并调整命令。用户仍需确认进程状态，错误结算不能证明外部影响已撤销。运行 packages/tool-shell/tests/shell.test.ts 和 packages/runtime/tests/shell-reconciliation.test.ts 检查超长命令、回答消费、真实凭证优先和适用范围。
