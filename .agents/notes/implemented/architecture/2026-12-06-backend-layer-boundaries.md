# Agent Note: 后端分层与运行边界

Status: implemented

## Problem

HTTP 路由直接读取业务存储桶，运行服务同时处理工作区、图版本与工具权限。业务编排也通过服务实例访问数据库，导致展示字段、检查点和副作用的责任交叉，维护单个边界时需要理解整条运行链路。

## Decision

入口装配 HTTP、应用服务和适配器。HTTP 只依赖公开应用操作与目录浏览接口；运行和图的响应由应用服务投影。运行调度用 `WorkflowContext` 向业务流程暴露阶段、问答、检查点与运行产物操作，不暴露数据库。工作区和图版本由 `WorkspaceCatalog` 管理，外部工具授权与执行委派给独立处理器。宿主只依赖模型调用契约；DeepSeek、SQLite、文件、Git 和下载适配器位于基础设施层。

该边界补充[工作流宿主](2026-12-01-workflow-primitives.md)、[需求讨论](2026-12-01-requirements-discussion-workflow.md)、[任务执行](2026-12-01-task-execution-workflow.md)、[Shell 审批](2026-12-01-native-shell-approval.md)和[规格生成图](../feature/2026-12-02-spec-to-materialized-workflow.md)的决定，不改变它们的运行或授权规则。

## Alternatives considered

只移动文件能减少单个目录的体积，改动也更小，但会保留 HTTP 直读存储和业务流程依赖具体服务的问题。完全引入仓储接口、事件总线和独立服务进程会隔离更多实现，但超出本地单进程场景所需，而且扩大恢复和事务边界的变化范围。

## Consequences

HTTP 路由、审批数据、操作键、快照格式和当前 Git 验收行为保持不变。生产代码与测试迁移到新的应用层、基础设施层模块路径，旧实现文件不再保留转发入口。业务执行仍直接使用具体 Git 原语，由 `WorkflowContext.effect` 保留原检查点边界，不承诺可替换 Git。

## Verification

HTTP 测试核对运行和图的响应字段及内部重试记录不外泄。既有运行测试覆盖取消与恢复、显式模型重试、工具审批与检查点、规格及图文件和 Git 交付；构建检查模块导入关系与类型契约。
