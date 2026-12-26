# Agent Note: 分开控制 Agent 的文件读取和写入范围

Status: implemented

## Problem

Agent 需要参考其他工作树或本机目录的资料。统一的目录检查会拒绝这些读取，放宽公共路径检查又会影响写入和独立节点。

## Decision

本文涉及的协作中的分派、目录和文件写入以[共享工作区决策](../architecture/2026-12-26-shared-workspace.md)为准。其余约束继续适用。

沿用[独立节点的模式选择](2026-12-19-workflow-file-text.md)，由宿主只给 Agent 的读取与搜索工具传递外部读取权限。搜索默认起点和写入边界仍为当前工作目录。[工具提示](../architecture/2026-12-18-dynamic-system-prompts.md)说明相对路径基准和可写范围。Shell 单独授权，启动目录遵循[工作树限制](../architecture/2026-12-16-git-worktrees.md)。

## Alternatives considered

恢复[目录授权列表](../simplification/2026-12-18-remove-workspace-roots.md)能逐个限定读取目录，但每次参考新的外部资料都需要重新配置。直接取消所有路径检查会放开补丁和移动目标，违反写入边界。

## Consequences

宿主可读的外部内容可能进入模型上下文，包括只读工作区中的 Agent 调用。搜索递归仍跳过符号链接，显式指定链接时按真实目标读取。运行附件和独立节点继续沿用原有目录限制。

## Verification

文件工具测试在临时目录对比两种模式，核对外部读取、搜索、宿主拒绝访问和跨目录写入。Shell 测试独立核对启动目录及审批目标。
