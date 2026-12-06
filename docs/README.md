# 设计文档总览

本目录说明项目的前端目标体验、本地后端的两条业务工作流及其运行宿主。前端体验规划见[前端体验规划](frontend-experience-plan.md)，前端接入看 HTTP 契约，后端组图看 TypeScript 调用参考；文档维护遵循[文档规范](AGENTS.md)。

## 1. 文档入口

| 要解决的问题 | 参考文档 |
|---|---|
| 规划从需求到交付的桌面端前端体验、页面职责、关键状态与验收标准 | [前端体验规划](frontend-experience-plan.md) |
| 从一段需求得到设计规格，或用已有规格执行任务；查询进度、回答问题、审批命令、编辑下次运行的流程图 | [双工作流接口与前端交接](run-api.md) |
| 定义节点与路由，派发动态 Agent，保存和恢复模型调用、问答及工具结果 | [后端工作流调用参考](workflow-primitives.md) |

## 2. 前端接入边界

[现有规划页面](../src/client/features/planning/App.tsx)仍请求 `/api/workflows` 和规划事件流，[后端路由](../src/server/app.ts)不提供这些接口。页面可以打开，但不能用来启动这两条工作流、查看运行状态或批准 Shell 命令。双工作流的交互入口是 HTTP API。
