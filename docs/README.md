# 设计文档总览

本目录说明项目的前端目标体验、本地后端的两条业务工作流及其运行宿主，不记录历史实现。前端体验规划见[前端体验规划](frontend-experience-plan.md)，前端接入看 HTTP 契约，后端组图看 TypeScript 调用参考；文档维护遵循[文档规范](AGENTS.md)。

## 1. 文档入口

| 要解决的问题 | 参考文档 |
|---|---|
| 规划从需求到交付的桌面端前端体验、页面职责、关键状态与验收标准 | [前端体验规划](frontend-experience-plan.md) |
| 从一段需求得到设计规格，或用已有规格执行任务；查询进度、回答问题、审批命令、编辑下次运行的流程图 | [双工作流接口与前端交接](run-api.md) |
| 定义节点与路由，派发动态 Agent，保存和恢复模型调用、问答及工具结果 | [后端工作流调用参考](workflow-primitives.md) |
| 从一句需求还是从已有规格开始？了解两条工作流如何交接、何时需要用户裁决，以及什么算交付 | [项目核心工作流](core-workflows.md) |
| 理解后端模块职责、执行基线准备、持久化与权限边界，查询 HTTP API 和 TypeScript 宿主契约 | [后端设计](backend/backend-design.md) |
| 查询 DeepSeek API 的配置、请求格式、流式响应与错误处理 | [DeepSeek API 接入参考](backend/deepseek-api.md) |

## 2. 前端接入边界

[前端入口](../src/client/app/main.tsx)提供双工作流工作台，通过 [HTTP 客户端](../src/client/features/workbench/model.ts)访问本地 `/api`。运行状态、图、问题和日志通过 HTTP 查询，答题和审批通过写接口提交。接口契约见[后端设计](backend/backend-design.md) §4。规划页仍保留独立入口，其 `/api/workflows` 和规划事件流不由当前后端提供。
