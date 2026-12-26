# Agent Note: 将外部操作证据和人工决定分开保存

Status: implemented

## Problem

登记意图后如果丢失回执，备注无法证明进程退出或远端写入。统一返回工具失败会让模型继续尝试用户希望放弃的工作，重复写入还可能无法撤销。

## Decision

本文涉及的协作中的分派、目录和文件写入以[共享工作区决策](../architecture/2026-12-26-shared-workspace.md)为准。其余约束继续适用。

活动 Agent 按操作版本生成待办，消费时重新核实证据，真实结果优先。前台命令没有任何退出记录时，用户确认进程未启动或已结束后可以跳过或要求 Agent 先检查再尝试。两种决定都返回工具错误，独立审查仍只从真实执行结果提取验收证据。指导进入原工具结果，后续请求重新审批。沿用[工具批次](../architecture/2026-12-16-tool-resumption.md)的检查点，操作记录只关联同一次调用中接下来的前台命令，重启不重复计数。

[进程归属](../architecture/2026-12-16-process-ownership.md)和路径锁独立判断。移动中断后两份文件仍在时保留锁。没有查询接口的 [MCP 调用](../architecture/2026-12-19-capability-authorization-and-recovery.md)可放弃等待，操作仍未知，保留工程锁、归档与删除限制。运行内对相同连接或目标的同名工具保守阻止再次提交，防止参数微调导致重复发送。

历史审查中，[启动失败与旧版人工结算](../bug-fix/2026-12-25-shell-missing-exit.md)的启动边界和旧回答仍有效，只有新待办替换选项。进程、工具批次和能力授权分别保留自身安全约束。其余工作台、调度与工作树笔记不定义本次决定。

## Alternatives considered

直接重放能减少模型请求，却可能重复发信或执行同一条超长命令。人工确认成功能推进流程，却补不出强制验收需要的真实凭证。将所有未知工具都暂停最保守，但无查询接口时用户无法放弃等待返回值。

## Consequences

出口报告明确列出未验证项。相同命令按工作目录和命令文本匹配，不能识别所有等价脚本。重试后先用前台命令检查现场时，该命令也会计入尝试。缺少远端幂等键时，同名 MCP 工具的其他合法请求也可能被拦截。

Windows 临时目录可能使用短名，测试夹具取完整路径并先关闭服务再清理 SQLite。用 tests/integration/shutdown.test.ts 连续中断两次检查审批与重启，用 tests/integration/capabilities.test.ts 模拟丢失回执，用 packages/runtime/tests/shell-reconciliation.test.ts 验证移动冲突、版本与迟到凭证。
