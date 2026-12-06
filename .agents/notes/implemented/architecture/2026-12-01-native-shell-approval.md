# Agent Note: 本地原生 Shell 按不可变调用逐条审批

Status: implemented

## Problem

用户要求在本机已有的工具链中直接执行命令，不依赖容器或强制操作系统沙箱。仅将命令的工作目录切换到 Git 工作树，不能限制进程读取工作树外的文件、访问网络或使用本机权限。

工作区绑定遵循[跨平台工作区目录选择](2026-12-02-workspace-directory-browser.md)；本篇定义独立的命令逐条审批。

## Decision

[执行工作流](2026-12-01-task-execution-workflow.md)分开授权目录和命令：选定并绑定工作区不授予 Shell 权限，也无需后端终端确认。每条 Agent Shell 调用（含单元测试）须展示确切命令、目录、Agent、任务、原因和风险，由用户在问答接口单次批准。模型文本和“我同意”业务答复不是批准凭据。拒绝不启动子进程，批准不外溢到同命令的下一次调用。

[进程适配器](../../../../src/server/infrastructure/worktree.ts)精简环境、截断输出、设置超时，不主动传入模型密钥。它不限制本机当前用户可访问的文件或网络。[依赖下载器](../../../../src/server/infrastructure/dependency.ts)只允许显式配置的 HTTPS 源，且不跟随重定向；该限制不是 Shell 的网络策略。运行记录先提交外部操作意图，未知结果中断而不是重试。不得向用户承诺进程退出可回滚文件或网络副作用。

## Alternatives considered

- 强制容器或系统沙箱可技术性限制命令，但不满足直接使用本机工具链、无需沙箱的选择。
- 一次授权整个运行更方便，却会自动批准模型后来生成、用户从未看过的命令。Shell 和测试均逐次确认；只有经审核的固定 Git 操作可以由宿主自动执行。

## Consequences

只适用于信任后端与工作区、能理解具体命令的本地单人模式。批准 Shell 即接受其本机权限，不代表与普通文件工具同等安全。无人批准时，需要 Shell 的调用不能推进。需求分析自身不获得 Shell 权限，见[分析工作流](2026-12-01-requirements-discussion-workflow.md)。

关联记录审计：与[基础层存储及权限](2026-12-01-workflow-primitives.md)部分重叠，基础层只发布工具请求，不绑定审批 UI 或操作系统。与已否决的[浏览器目录持久化](../../rejected/feature/2026-12-01-weave-persistence-and-editable-artifacts.md)仅在目录授权上重叠，不继承浏览器文件句柄。
