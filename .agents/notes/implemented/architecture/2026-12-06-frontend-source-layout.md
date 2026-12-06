# Agent Note: 按入口与功能组织前端源码

Status: implemented

## Problem

客户端入口、规划工作流、双工作流工作台和独立画布检查页分散在不同层级。旧规划页与当前工作台的职责不同，测试和文档也直接引用源码路径，移动文件时必须保持这些入口一致。

## Decision

生产入口位于 `src/client/app/`，页面按功能分别位于 `src/client/features/planning/` 与 `src/client/features/workbench/`。两项功能共用的客户端组件位于 `src/client/shared/`；跨客户端和服务端使用的领域契约继续位于 `src/shared/`。手动画布检查页位于 `tools/ui-edge-check/`，作为独立开发辅助页保留。测试、HTML 模块入口和文档链接使用对应的新路径。

现有[双工作流工作台提案](../../proposed/architecture/2026-12-02-dual-workflow-chat-workbench.md)及[需求讨论](2026-12-01-requirements-discussion-workflow.md)、[规格生成工作流](../feature/2026-12-02-spec-to-materialized-workflow.md)决定具体业务行为，与目录结构部分重叠，仍保持原职责；本决定仅更新这些记录中的源码路径。

## Alternatives considered

- 继续把客户端入口、页面和状态模块放在同一层，移动成本较小；但仍难以区分生产入口、功能归属和开发辅助页。
- 删除未由生产入口使用的规划页面可减少源码体积；但用户要求整理文件，没有要求移除可访问页面或相关行为，因此保留并归入规划功能。

## Consequences

客户端目录能按应用入口、功能和共享组件定位，画布检查页不再混在仓库根目录。跨功能移动需要维护相对导入，测试与文档路径也随源码目录变化。规划页面仍是独立于当前双工作流入口的旧接口页面，其行为边界不因本次路径整理改变。

## Testing

TypeScript 检查、IDEA 项目构建和自动化测试验证移动后的源码与导入。Vite 已解析新 HTML 入口并转换模块，但构建进程清理临时目录时遇到 Windows `Access is denied`，因此完整生产打包未确认。决策笔记树和格式校验通过；归档校验报告两篇已有归档笔记哈希不匹配。手动画布检查页通过 `/tools/ui-edge-check/ui-edge-check.html` 访问。
