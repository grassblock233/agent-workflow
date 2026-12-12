# 设计文档总览

本目录说明统一任务工作区的用户流程、本地后端的两条业务工作流及其运行宿主，不记录历史实现。用户流程见[项目核心工作流](core-workflows.md)，后端模块与业务规则见[后端设计](backend/backend-design.md)，HTTP 接口和 TypeScript 宿主契约见[后端 API 参考](backend/api.md)；文档维护遵循[文档规范](AGENTS.md)。

## 1. 文档入口

| 要解决的问题 | 参考文档 |
|---|---|
| 从一句需求还是从已有规格开始？了解两条工作流如何交接、何时需要用户裁决，以及什么算交付 | [项目核心工作流](core-workflows.md) |
| 从界面操作追踪前端请求、运行快照、执行画布与图版本，并定位常见接入问题；不重复完整 HTTP 契约 | [前端 API 接入与排障](frontend/api-integration.md) |
| 查询 Bootstrap Icons 的选用、按钮标注与字体加载；不涉及执行图布局 | [前端图标规范](frontend/icons.md) |
| 理解后端模块职责、执行基线准备、持久化与权限边界 | [后端设计](backend/backend-design.md) |
| 查询 HTTP 请求与响应、状态码、错误约定和 TypeScript 宿主契约 | [后端 API 参考](backend/api.md) |
| 查询 Agent 预设的维护入口、各角色的提示词来源、图版本覆盖和消息组装；不含完整提示词或授权规则 | [Agent 提示词来源](backend/agent-prompt-sources.md) |
| 查询 DeepSeek API 的配置、请求格式、流式响应与错误处理 | [DeepSeek API 接入参考](backend/deepseek-api.md) |

## 2. 前端接入边界

[前端入口](../src/client/app/main.tsx)提供统一任务工作区。页面如何调用本地 `/api`、刷新状态和渲染执行图，见[前端 API 接入与排障](frontend/api-integration.md)；任务阶段与交接见[项目核心工作流](core-workflows.md)，完整接口契约见[后端 API 参考](backend/api.md)。
