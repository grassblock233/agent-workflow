# 设计文档总览

本目录说明本机工作台、运行服务和可复用包的行为。安装与启动见[项目入口](../README.md)，架构取舍见[决策笔记](../.agents/notes/implemented/architecture/)，文档维护遵守[文档规范](AGENTS.md)。

## 1. 阅读入口

### 1.1 架构总览

从工作台发起的 REST 命令经 [@weave/http](../packages/http/README.md) 交给 Core；Core 绑定工程资源，Workflow 按依赖调度节点。实线表示运行时调用或消息传递，虚线展开[任务执行模板](../packages/workflow-modules/docs/task-execution.md)中的一次交付。

```mermaid
flowchart TD
    UI("Web · client 工作台") -->|REST 命令| H("http · 路由与事件传输")
    H -->|SSE 事件| UI
    H -->|命令与查询| Core("core · 应用服务")
    Core -->|事件| H
    Core -->|工程资源与运行镜像| Proj("projects · 工程管理")
    Proj --> Files[(".weave · 工程目录")]
    Core --> R("runtime · 节点执行环境")
    Core --> Del("delivery · 受审交付")
    Del --> Git[("Git · 受审提交")]
    Core --> DB[("dao · SQLite")]
    Proj --> DB
    Del --> DB
    Core --> Log("log · 轨迹与诊断")
    Core --> W("workflow · 图调度")
    W -->|调用已注册处理器| R
    R --> M("workflow-modules · 业务流程")
    R --> A("agent-node · Agent 循环")
    M --> A
    R -->|独立工具节点| T("tool · 工具执行器")
    A --> P("system-prompt · 系统消息")
    A --> C[("context · 实例上下文")]
    A --> L("llm-api · 模型调用")
    C -->|压缩| L
    A --> T
    T --> F("文件与 Shell")
    T --> Q("用户提问与成员管理")

    M -.-> Planner("编排 Agent")
    Planner -.->|提交并校验| Plan["正式任务计划"]
    Plan -.->|导出| Doc["task.md"]
    Plan -.->|按配置确认| Graph["执行子图"]
    Graph -.->|分配 Git 工作树| Coder("编码 Agent")
    Coder -.-> Result["代码提交与任务总结"]
    Result -.-> Review["汇总与独立审查"]

    classDef component fill:#edf3ff,stroke:#91afff,color:#203659
    classDef state fill:#f3edff,stroke:#ad91ec,color:#49306e
    class UI,H,R,Proj,Del,Core,Log,W,M,A,P,L,T,F,Q,Planner,Coder component
    class DB,Git,Files,C state
```

编排 Agent 和编码 Agent 共用同一套 Agent 循环，各自持有独立上下文。执行子图和 `task.md` 都来自正式任务计划，编辑导出的文件不会改变调度。详见[模板交接](development/architecture.md#3-两套内置工作流如何交接)。

### 1.2 按问题查阅

| 要查或更新的事实 | 主文档 |
| --- | --- |
| 跨包调用、节点选择、模板交接与源码依赖 | [架构与包分工](development/architecture.md) |
| 单个包的公开用法、参数、限制和示例 | 从[包索引](../packages/README.md)进入各包 README 和专题 |
| 可重复的跨模块验收条件 | [测试策略](development/testing.md) |
| 实测环境、结果和覆盖缺口 | [测试记录](../tests/README.md) |
| 设计依据、被放弃的方案与代价 | [决策笔记](../.agents/notes/) |

下文按任务和接口列出具体入口。变更同时涉及多个主题时，按[文档同步流程](AGENTS.md#随代码同步)逐项核对。

## 2. 使用教程

| 目标 | 入口和边界 |
| --- | --- |
| 创建、打开和迁移工程 | [工程与欢迎页](guides/projects.md)负责目录、模板、本机状态和迁移；交互见[工程工作台](guides/workbench.md) |
| 在工程工作台搭建工作流、管理角色、记忆池与模块并运行 | [工程工作台](guides/workbench.md)覆盖欢迎页、编辑器、Agent、工具库、记忆池、模块、运行视图、底栏与验收场景；[工程与欢迎页](guides/projects.md)负责目录、模板与迁移 |
| 从空白图到交付 | [运行与交付](guides/run-and-deliver.md)介绍文本流程、软件开发交接和受审成果 |
| 在群聊模板中按议题发言并裁决，或让编排 Agent 组建成员、确认并执行动态子图 | [群聊模块](../packages/workflow-modules/docs/group-chat.md) · [Agent 执行模块](../packages/workflow-modules/docs/agent-execution.md)；运行图变更与另存见[工程与欢迎页](guides/projects.md) |
| 在能力库管理技能与 MCP 服务、给角色绑定能力并在运行前选择技能 | [工程工作台](guides/workbench.md#63-能力库) · [能力库、技能与 MCP 接口](backend/api.md#13-能力库技能与-mcp) |
| 在运行视图中定位节点与边、过滤日志、处理待办与审批、局部重跑并核对交付 | [工程工作台](guides/workbench.md#52-运行视图与调试) · [接口参考](backend/api.md#12-工程资源库与连接测试) |
| 运行工程端到端测试 | [浏览器回归](../tests/e2e/README.md)说明浏览器条件与覆盖范围 |

## 3. 接口和架构参考

| 主题 | 主要文档 | 包级接口与示例 |
| --- | --- | --- |
| 工程与欢迎页 | [工程目录、模板和迁移](guides/projects.md) · [欢迎页交互](guides/workbench.md#1-欢迎页) | [Core](../packages/core/README.md#工程目录与工程-api) · [Client](../packages/client/README.md) |
| 工作台、图标和布局 | [工作台布局与交互](guides/workbench.md) · [图标规范](reference/icons.md) | [Web 入口](../apps/web/README.md) · [Client](../packages/client/README.md) |
| 进程和工作区 | [后端设计](backend/backend-design.md) | [Server](../apps/server/README.md) |
| 桌面应用与 Host | [桌面应用与 Host 边界](development/architecture.md#7-桌面应用与-host-边界) | [Desktop](../apps/desktop/README.md) |
| 本机 REST、SSE 和运行快照 | [请求、事件与响应字段](backend/api.md) · [浏览器重连与状态合并](reference/browser-sync.md) | [HTTP](../packages/http/README.md) · [Core](../packages/core/README.md) |
| 受审交付与规格导出 | [仓库和受审文件](backend/api.md#10-仓库和受审文件) · [应用到当前分支](backend/api.md#11-应用到当前分支) | [Delivery](../packages/delivery/README.md) · [Core](../packages/core/README.md#受审交付) |
| 节点、端口、依赖、暂停和恢复 | [图引擎](../packages/workflow/README.md) | [可执行样例](../packages/workflow/tests/graph.test.ts) |
| 工具授权、目录范围与 Shell 审批 | [工程与欢迎页](guides/projects.md#3-本机状态与授权) · [Shell 授权](backend/api.md#9-shell-授权) | [Shell](../packages/tool-shell/README.md) · [文件](../packages/tool-file/README.md) |
| 实例所有权、系统消息与任务输入 | [角色来源](backend/agent-prompt-sources.md) | [Runtime](../packages/runtime/README.md) · [Agent](../packages/agent-node/README.md) · [提示词组装](../packages/system-prompt/README.md) |
| 模型协议和连接 | [模型配置](backend/deepseek-api.md) | [模型客户端](../packages/llm-api/README.md) |
| 估算、压缩、程序注入 | [实例上下文](../packages/context/README.md) | [预算和切分测试](../packages/context/tests/context.test.ts) |
| 审批、提问、文件、命令和角色 | [通用工具执行器](../packages/tool/README.md) | [文件](../packages/tool-file/README.md) · [Shell](../packages/tool-shell/README.md) · [业务提问](../packages/tool-ask-user/README.md) · [角色管理](../packages/tool-agent-manage/README.md) |
| 技能发现、MCP 连接与工具授权 | [能力库接口](backend/api.md#13-能力库技能与-mcp) · [工程与工作台](guides/workbench.md#63-能力库) | [Skill](../packages/skill/README.md) · [Skill 文件系统](../packages/skill-filesystem/README.md) · [Tool Skill](../packages/tool-skill/README.md) · [MCP Client](../packages/mcp-client/README.md) · [MCP Manager](../packages/mcp-manager/README.md) |
| 落盘和可观测性 | [SQLite 存储](../packages/dao/README.md) | [日志与脱敏](../packages/log/README.md) |

## 4. 内置工作流

[业务模块目录](../packages/workflow-modules/README.md#模块目录)列出公开端口和运行时状态。下表按任务顺序指向各模块维护的专题。

| 工作流 | 业务规则 | 输出与交付 |
| --- | --- | --- |
| [需求分析](../templates/workflows/requirement-analysis/workflow.json) | [主持式讨论](../packages/workflow-modules/docs/multi-agent-debate.md) · [审查与退回](../packages/workflow-modules/docs/requirement-analysis.md) | [规格版本与 Markdown](../packages/workflow-modules/docs/spec.md) |
| [群聊](../templates/workflows/group-chat/workflow.json) | [群聊](../packages/workflow-modules/docs/group-chat.md) · [主持式讨论](../packages/workflow-modules/docs/multi-agent-debate.md) | 公开记录与汇总结论 |
| [Agent 动态执行](../templates/workflows/agent-execution/workflow.json) | [Agent 执行](../packages/workflow-modules/docs/agent-execution.md) | 任务文档、总结、可执行子图、成员与图变更 |
| [任务执行](../templates/workflows/task-execution/workflow.json) | [任务计划](../packages/workflow-modules/docs/task-planning.md) · [工作树与独立审查](../packages/workflow-modules/docs/task-execution.md) | [受审文件](backend/api.md#10-仓库和受审文件) · [应用到当前分支](backend/api.md#11-应用到当前分支) |
