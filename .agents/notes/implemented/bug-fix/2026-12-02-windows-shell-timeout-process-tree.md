# Agent Note: Windows Shell 子进程超时终止

Status: implemented

## Problem

Windows 原生 Shell 调用通过 `cmd.exe` 包装。超时或取消时只终止包装进程，命令启动的后代仍可能继承 stdout/stderr 管道，使 Node `close` 事件不触发。执行 Agent 因此一直等待，运行保持 `running`，且不会继续发起模型调用。

## Decision

[Shell 执行器](../../../../src/server/infrastructure/worktree.ts)在 Windows 超时或取消时使用 `taskkill.exe /T /F` 终止包装进程树，并隐藏包装与清理窗口；Unix 继续以进程组信号清理。清理只对本次已批准的 Shell 子树生效，超时结果仍由原来的 `close` 路径记录。

## Alternatives considered

- 仅结束 `cmd.exe` 实现最简单，但留下子进程并保持继承管道打开，不能保证 Promise 收敛。
- 将 Windows 命令从 Shell 模式改为直接启动可避免包装进程，但会破坏当前批准命令的 shell 语法兼容性，并需要另行设计解析和审批。

## Consequences

超时和取消能关闭 Windows 命令后代，避免工作流永久等待；代价是依赖 Windows `taskkill.exe`。若清理工具本身不可启动，会回退终止直接子进程，不能保证所有 Windows 配置都能清除后代。

## Testing

进程树清理需要在 Windows 上分别触发超时和取消，确认命令后代退出、继承的输出管道关闭且运行不再卡在 `running`。原修复未执行此平台验证。
