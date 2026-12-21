# Agent Note: 在工程设置中查看和调整工作区工具授权

Status: implemented

## Problem

新版工作台的工程设置此前只展示名称、目录、缺失依赖和迁移预览；工作区的工具策略、文件写入开关与附加目录只能通过旧版 `#legacy` 资源设置或直接调用接口修改。任务 12 的整体验收与“权限教程”需要在新工作台内核对和调整工程授权，并验证授权变化后运行中的等待与阻塞原因给出明确提示；同时还要保留 Shell 逐次确认、工作区禁止优先等既有授权语义。

## Decision

[工程设置](../../../../packages/client/src/library/ProjectSettings.tsx)增加“工具与授权”卡片，直接读写当前工程对应的工作区记录：

- 从合并目录的 `workspaces` 中按工程 ID（即工作区 ID）读取工作区版本、`grants` 与 `write`；目录加载完成后同步到表单。
- 每项工具提供自动执行、每次询问、禁止三档，文件写入提供开关；工具列表来自节点目录的 `tools`，未提供时回退到已有授权键。Shell 旁显示直接在本机运行的风险提示。
- 保存调用既有工作区资源发布接口 `workspaces`（携带 `id` 与 `expectedVersion`），成功触发 `workspacePolicyChanged` 与 `workspace.policy` 事件并重新读取资源；失败按统一错误说明展示，不修改本地表单已填内容。
- 授权只保存在本机工作区的授权记录中，不写入工程目录；工程迁移后仍需重新确认。运行级 Shell 策略仍由运行接口单独管理，不由此卡片代替；已提交的等待在恢复执行时重新核对授权，新请求按当前授权检查。
- 工程设置标题区与说明同步提示可调整工具授权；权限文档在[工程与欢迎页](../../../../docs/guides/projects.md)与[工程工作台](../../../../docs/guides/workbench.md)中登记。

## Alternatives considered

- 继续只在旧版资源设置中编辑授权：不需要新代码，但新工作台用户无法核对和调整工程权限，授权变化只能绕到 `#legacy` 验证；改为在新的工程设置内提供入口。
- 新增项目级授权接口：可以只暴露需要的字段，但会与现有工作区资源发布和 `workspace.policy` 通知重复；改为复用既有工作区记录与版本校验，保持运行中授权更新的唯一来源。
- 只允许在新建工程或迁移时设置授权：实现较小，但无法在运行过程中验证授权变化与恢复提示；改为随时可改，由运行时在请求与恢复时检查。
- 保留文件写入开关，方便验证只读工程。目录范围见[移除附加目录授权](../simplification/2026-12-18-remove-workspace-roots.md)。

## Consequences

保存授权会更新本机工作区记录并递增内部版本，使运行中快照通过 `workspace.policy` 刷新；正在等待的提权操作在恢复时重新预检，可能返回撤销或目标变化错误。授权编辑器不负责模型/凭据和运行级 Shell 策略；这些仍在模型配置与运行控制接口中处理。目录迁移后表单显示默认授权，需要用户重新设置。工程设置页新增的静态渲染测试只验证字段与选项，实际授权变更由客户端交互通过工作区接口完成。

## Testing

[工程设置测试](../../../../packages/client/tests/projectSettings.test.ts)以静态渲染验证工具列表、当前授权值、文件写入开关与保存入口；工作区资源更新与 `workspace.policy` 语义沿用既有[资源库](../../../../packages/core/tests/library.test.ts)与[上下文/服务测试](../../../../tests/integration/service.test.ts)。授权变化在运行等待复核与系统暂停恢复中生效，由[工作台契约测试](../../../../tests/integration/workbench-contract.test.ts)与[能力边界测试](../../../../tests/integration/capability-boundaries.test.ts)覆盖。
