# Agent Note: Windows Shell 子进程超时终止

Status: implemented

## Problem

Windows 原生 Shell 调用通过 `cmd.exe` 包装。超时或取消时只终止包装进程，命令启动的后代仍可能继承 stdout/stderr 管道，使 Node `close` 事件不触发。执行 Agent 因此一直等待，运行保持 `running`，且不会继续发起模型调用。

## Decision

[Shell 执行器](../../../../src/server/infrastructure/worktree.ts)在命令正常结束时等待 `close` 收齐输出。达到 120 秒超时或收到取消信号时，主动关闭输出管道的读取端，并以空退出码和已捕获的输出结束调用。Windows 对尚未退出的包装进程使用 `taskkill.exe /T /F` 清理进程树，Unix 使用进程组信号。清理独立于调用收尾。

## Alternatives considered

- 仅结束 `cmd.exe` 实现最简单，但留下子进程并保持继承管道打开，不能保证 Promise 收敛。
- 将 Windows 命令从 Shell 模式改为直接启动可避免包装进程，但会破坏当前批准命令的 shell 语法兼容性，并需要另行设计解析和审批。
- 超时后继续等待 `close` 可以保留清理期间的输出，但 `start /b` 派生的进程可以在包装进程退出后继续持有管道，使调用无限期等待。

## Consequences

超时和取消能让工作流结束等待。后台后代可能在包装进程退出后继续存活，仍在管道中的输出也可能丢失。若 Windows 清理工具无法启动，会尝试终止直接子进程。

## Testing

`tests/run-service.test.ts` 用 Windows 后台进程持有管道，分别触发超时和取消，并校验空退出码与已捕获的输出。正常完成的路径由 Shell 审批和执行日志测试覆盖。
