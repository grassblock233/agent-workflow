# 设计文档总览

本目录说明本地工作流服务的设计与接口，不描述页面布局或历史实现。文档维护遵循[文档规范](AGENTS.md)。

## 1. 文档入口

| 要解决的问题 | 参考文档 |
|---|---|
| 理解后端模块职责、需求分析与任务执行、持久化和权限边界；查询 HTTP API 和 TypeScript 宿主契约 | [后端设计](backend-design.md) |

## 2. 前端接入边界

[前端入口](../src/client/main.tsx)挂载 Workbench，通过 [HTTP 客户端](../src/client/workbench/model.ts)访问本地 `/api`。运行状态、图、问题和增量日志通过 HTTP 查询，答题和审批通过写接口提交；接口契约见[后端设计](backend-design.md) §4。
