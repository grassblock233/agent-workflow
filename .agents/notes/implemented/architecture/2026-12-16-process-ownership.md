# Agent Note: 将后台进程交给创建实例管理

Status: implemented

## Problem

审批或业务问题可能长时间等待。按单次调用清理会在等待中停止服务，按整个运行共享又使另一角色可以终止该服务。

## Decision

单个工厂持有进程表，模型只取得不透明标识。前台超时分段计时，Unix 用进程组，Windows 包装器执行前进入 Job Object。输出由宿主注入脱敏器。核对失败保留未知状态，缺少退出记录的前台调用另有[旧待办兼容规则](../bug-fix/2026-12-25-shell-missing-exit.md)。停止操作只接受原所有者、工作目录及进程标识匹配的可靠退出记录，核对选择见[人工决定](../feature/2026-12-26-agent-reconciliation.md)。

[原生审批](../../archived/architecture/2026-12-01-native-shell-approval.md)仍约束命令授权。[Windows 超时](../../archived/bug-fix/2026-12-02-windows-shell-timeout-process-tree.md)指出只终止包装器会遗留管道。旧画布和日志记录不约束进程所有权。

## Alternatives considered

复用终端可以保留目录和变量，却让下一条命令的实际环境偏离审批信息。按数字 PID 接管历史进程很方便，但无法证明重启后的归属。

## Consequences

取消调用只停止在途前台，回收实例需要等待所有进程。作用域外脱离的子进程无法保证清理。`packages/tool-shell/tests/shell.test.ts` 检查时限、所有权、截断和退出码。Windows 和 macOS 的真实行为需在对应系统运行。

## 重启证据

宿主在收到进程退出通知时保存不透明进程标识、退出原因、状态码和有限输出，独立于下一次批次提交。停服同时处理所有待答实例和在途任务，模型中断留待显式重发。正常关闭时退出通知随调用恢复，只有后台启动记录时保留未知并停止派发。前台故障用例在退出凭证与调用结果之间中断，检查重启后输出文件只有一行。
