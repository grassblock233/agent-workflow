# Agent Note: 执行成员直接共享工作区，独立审查读取现场

Status: implemented

## Problem

用户希望成员基于尚未提交的编辑协作，并能在普通目录、未首次提交的仓库或仓库子目录运行。以 Git 提交为起点会遗漏这些编辑。独立检出、合并与应用还会使用户看到的文件和审查者读取的文件不同。

## Decision

[编排器](../../../../packages/workflow-modules/src/team/execute.ts)按获准的计划、依赖和并发上限安排工作。所有成员使用绑定的工作区，允许同时修改同一文件。编排器和成员通过任务顺序和消息协调。保留工程占用锁、目录授权、工具权限和命令审批。

`submit_task_result` 收取成员的文字报告。任务板核对代次、分派、成员、调用和任务修订，工作调用成功结束后才登记任务完成。改派和重规划使原调用失效。文件写入立即生效，任务状态变化不撤回写入。

[独立审查](../../../../packages/workflow-modules/src/team/stages.ts)读取同源设计、编排器总结和工作区文件，使用受限的验证命令，按本轮调用记录证据。退回后在原目录返工。判断控制工作流走向。右侧 Git 清单只读，宿主不创建或管理工作树、提交或分支。旧数据不迁移，磁盘已有工作树与分支保持原状。

成员正常结束却漏交报告时，[原分派等待用户确认](../../../../tests/integration/team.test.ts)。每次补交使用独立调用，仅允许报告成果或阻塞。按 Git 清单核对可以发现漏报文件，但共享目录中无法可靠区分用户和并行成员的写入。限制补交工具可避免重复写入，代价是成员只能依据已有记录报告，证据不足时须报告阻塞。

## 相关决定

本决策取代下列笔记中依赖 Git 执行、工作树租约、路径锁或受审提交的部分。原有的审批、调用身份、审查来源、工具恢复、工程范围和模块职责仍有独立依据。

- 工作树隔离、合并及交付涉及[用 Git 事实绑定任务、工作树和受审提交](2026-12-16-git-worktrees.md)、[独立出受审交付包 @weave/delivery](2026-12-18-delivery-package.md)、[编排器在合并后总结，执行图出口核验交付](2026-12-21-supervisor-integration.md)、[编排器沿用对话和工具，运行面板显示宿主合并与清理](2026-12-21-supervisor-continuity.md)、[用实际审查链登记多项交付](2026-12-20-review-chain.md)、[审查问题清零后才允许交付](../bug-fix/2026-12-19-clear-issues-before-delivery.md)。
- 协作中的分派、目录和文件写入涉及[计划版本与团队代次分开管理](2026-12-20-team-board.md)、[团队自主认领与主画布团队子图](2026-12-21-team-autonomy-and-subgraph.md)、[团队运行中的命令回滚与重规划清理](../bug-fix/2026-12-21-team-command-rollback-and-replan-cleanup.md)、[区分授权和工具结果结算](2026-12-16-tool-resumption.md)、[将外部操作证据和人工决定分开保存](../feature/2026-12-26-agent-reconciliation.md)、[分开控制 Agent 的文件读取和写入范围](../feature/2026-12-25-agent-external-read.md)。
- 运行前置条件与 Git 入口涉及[工程共享 Git 待办与现场确认](../feature/2026-12-19-project-git-readiness.md)、[工程终端宿主与按工程裁剪的 Git 变更清单](../feature/2026-12-19-terminal-host-and-git-changes.md)、[底部面板仅保留待办与问题](../simplification/2026-12-21-bottom-panel-tasks-and-issues.md)、[收尾统一工作台的文件历史交付、轨迹分页与项目轨迹](../feature/2026-12-18-run-view-followups.md)。
- 工作树与受审交付相关契约涉及[让工作流模块管理协作过程](2026-12-16-workflow-modules.md)、[提取共享公开契约包](2026-12-18-shared-contracts-package.md)、[按最终工具绑定组装业务系统消息](2026-12-18-dynamic-system-prompts.md)、[桌面 Host 复用 Electron Node 模式与 XDG 私有目录](2026-12-19-desktop-host-runtime-and-xdg.md)、[为桌面 Host 抽出无副作用的 Server 启动工厂](2026-12-19-server-factory.md)、[桌面标题栏由页面渲染，原生快捷键、目录、定位、下载与主题由主进程集中把关](../feature/2026-12-19-desktop-titlebar-and-native-interactions.md)。

端口类型、二元判断、文本图、工作台版本、角色库、欢迎页、运行调试与附加目录的决定仅在背景或示例提及旧机制，原有独立决定不变。

## Alternatives considered

独立工作树能按提交追踪归属，隔离并行编辑，并让审查与应用指向相同版本。它要求有可用的仓库和基线，还需跨进程恢复提交、合并与清理状态，无法直接满足普通目录和实时编辑要求。

路径互斥可以减少覆盖，但会阻止同一文件上的并行协作，Shell 和外部编辑也不受文件工具的锁约束。

## Consequences

成员可能覆盖彼此或用户的文件。失败、取消、改派和重规划后已写入内容保留。系统不区分改动归属，不保存用于回滚的文件快照。审查证据描述取证时的现场，无法保证随后文件内容不变。

## Testing

[启动矩阵](../../../../tests/integration/workspace.test.ts)覆盖四类目录。[团队执行](../../../../tests/integration/team.test.ts)覆盖并行写入、取消与恢复。[两轮执行](../../../../tests/integration/two-rounds.test.ts)和[浏览器流程](../../../../tests/e2e/business.ts)核对工作区文件、退回、复审和 Git 状态。
