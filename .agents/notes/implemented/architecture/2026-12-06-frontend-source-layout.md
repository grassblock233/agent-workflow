# Agent Note: 按入口与功能组织前端源码

Status: implemented

## Problem

客户端入口、规划工作流、双工作流工作台和独立画布检查页分散在不同层级。旧规划页与当前工作台的职责不同，测试和文档也直接引用源码路径，移动文件时必须保持这些入口一致。

## Decision

生产入口位于 `src/client/app/`，现行前端功能位于 `src/client/features/tasks/`，客户端共用组件位于 `src/client/shared/`，跨客户端和服务端使用的领域契约位于 `src/shared/`。旧页面移除及相关能力归属见[统一任务工作区](../feature/2026-12-07-task-workspace-only.md)。

现有[双工作流工作台提案](../../proposed/architecture/2026-12-02-dual-workflow-chat-workbench.md)及[需求讨论](2026-12-01-requirements-discussion-workflow.md)、[规格生成工作流](../feature/2026-12-02-spec-to-materialized-workflow.md)决定具体业务行为，与目录结构部分重叠，仍保持原职责；本决定仅更新这些记录中的源码路径。

## Alternatives considered

- 继续把客户端入口、页面和状态模块放在同一层，移动成本较小；但仍难以区分生产入口、功能归属和开发辅助页。
- 删除未由生产入口使用的规划页面可减少源码体积；但用户要求整理文件，没有要求移除可访问页面或相关行为，因此保留并归入规划功能。

## Consequences

客户端目录按入口、功能和共享组件组织。规划页和独立画布检查页均不再随当前前端提供；跨功能移动仍须同步相对导入、测试和文档引用。

## Testing

目录迁移时曾用 TypeScript、IDEA 构建、自动化测试和独立检查页验证导入。检查页仅用于当次迁移，不是现行验收入口。当前构建入口是 `npm run build`（TypeScript 与 Vite），回归入口是 `npm test`。
