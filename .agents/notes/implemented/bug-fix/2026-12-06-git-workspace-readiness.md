# Agent Note: Git 工作区可发起执行，并在运行内准备基线

Status: implemented

## Problem

在本机 Linux 上选择已有 `.git` 且已经初始化的目录后，任务工作区仍可能提示“Git 执行前提未满足”。原先绑定与查询用严格的 `baseline()` 计算 `gitReady`，把非根目录、无法识别的仓库、Git 配置未通过检查、detached HEAD 和无提交等情况折叠为 `false`。`git init` 后尚无首次提交是一个可以由代码解释的触发条件，不能认定是此次本机报告的唯一原因。

工作区识别和基线检查共用一个判断会把本可进入执行准备的仓库挡在入口之外，无法在运行内解释阻塞条件或询问用户。

## Decision

[工作区目录服务](../../../../src/server/application/workspace-catalog.ts)通过只读 Git 探测核验工作树根目录，保留原布尔字段 `gitReady`。无提交或 detached HEAD 不影响探测；伪造或损坏的 `.git`、普通目录和子目录不能仅凭可见的 `.git` 或属于某个仓库而通过。绑定和查询不写 Git；现有目录范围见[工作区选择](../architecture/2026-12-02-workspace-directory-browser.md)。

[执行运行](../../../../src/server/application/run-service.ts)在 `planning` 阶段、编排器和任务 Agent 派发及任务 worktree 创建前完成准备。直接执行与规格发布后的自动交接复用同一入口；启用交接的[需求分析](../architecture/2026-12-01-requirements-discussion-workflow.md)只检查是否为工作树根目录，不准备基线。配置约束在准备时检查；固定 Git 写入由后端执行，不扩展 [Agent 的 Shell 权限](../architecture/2026-12-01-native-shell-approval.md)。

干净且有提交的本地分支直接用作基线；干净的 detached HEAD 从当前提交新建并切换到基于运行 ID 的分支，不覆盖同名分支。空仓库通过现有业务问答取得明确同意并重新检查后，以空树创建无父提交，不使用用户索引，并且仅在该分支引用尚不存在时写入。拒绝、首次提交前已有项目文件或暂存内容、其他脏工作区以及未审核的 Git 配置均使本次准备失败，不代替用户暂存、提交、重置或清理。

写入前保存意图，核对结果后保存分支和提交。恢复复用已确认结果及已有执行运行保存的基线，不能从同名分支或当前 HEAD 推断未确认的写入成功；结果不明时进入 `interrupted`，不自动重放。仍由原有[任务执行工作流](../architecture/2026-12-01-task-execution-workflow.md)执行隔离、审查和交付，恢复行为见[后端设计](../../../../docs/backend/backend-design.md) §2、§3.1，接口形状见[后端 API 参考](../../../../docs/backend/api.md) §4–§5；不改前端任务工作区、HTTP 接口形状或数据库结构。

## Alternatives considered

- **保留严格的 `gitReady`，让用户先在终端整理 Git。** 无需运行内 Git 写入或恢复处理，入口能继续保证已有基线；但刚初始化的仓库和干净的 detached HEAD 仍被统一提示拦住，无法依实际状态处理。
- **在绑定时修正 HEAD 或创建首次提交。** 返回 `gitReady` 时就能保证基线齐备，执行入口也无须等待；但选择和查询工作区不是对 Git 写入的授权，绑定操作也不具备执行运行的持久化意图、用户答复和中断记录。

## Consequences

用户能在初始仓库发起执行，也能在运行内看到准确的阻塞原因。代价是部分拒绝延后到 `planning`：`gitReady: true` 不代表配置、工作区和已有提交都满足执行要求。已有用户内容需要用户自行处理后重开执行，拒绝空提交也不在原运行循环追问。

本地仓库可能在检查与写入之间被外部操作改变。写前复查、引用不覆盖及写后核对限制副作用，但本地文件系统、Git 和 SQLite 不组成同一事务。发生不确定写入时保留现场，由用户核对；取消不回滚已确认的 Git 操作。

## Verification

[运行服务回归测试](../../../../tests/run-service.test.ts)使用真实临时 Git 仓库验证只读绑定与查询、工作区状态分类、等待授权、拒绝及答复后复查、自动交接、取消、历史基线及重启不重放。原有执行回归继续验证独立审查与交付门禁。默认测试环境及限制见[可移植测试套件](../testing/2026-12-02-portable-test-suite.md)。
