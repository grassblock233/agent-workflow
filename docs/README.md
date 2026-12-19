# 设计文档总览

本目录说明本机工作台、运行服务和可复用包的行为。安装与启动见[项目入口](../README.md)，架构取舍见[决策笔记](../.agents/notes/implemented/architecture/)，文档维护遵守[文档规范](AGENTS.md)。初次体验从[从启动到回看](guides/walkthrough.md)开始；调整引擎时先读[单份资源与引用](backend/resources.md)与[运行生命周期与快照](backend/runs.md)，再读[模块与执行子图](backend/modules.md)和[工程接入与接口边界](development/integration.md)。

## 1. 从一次运行理解工作台

用户在工作流画布上启动任务，节点就地显示进度。单击节点查看过程，双击有子图的模块进入内部。Agent 询问时，画布底部出现问题卡。完成后可以立即改图，上一轮的执行信息保留到下一次成功启动。运行历史打开当时的只读画布。

~~~text
工程名称  ·  工程目录
┌──────────┬─────────────────────────────────────────────────────┐
│ 工作流   │  需求分析 ②    任务编排与执行 ●          ■ 终止     │
│ 模型库   ├─────────────────────────────┬───────────────────────┤
│ Agent 库 │  任务编排与执行 › 任务执行  │ 节点  属性  运行  Git ›│
│ 能力库   │                             │                       │
│ 模块库   │  ✓ 准备 ──┬─ ◉ 前端开发     │ 前端开发 · 执行中     │
│ 运行历史 │           └─ ◷ 后端开发     │ 我先核对入口文件。    │
│          │                             │ ▸ 已读取 3 个文件     │
│          │  ╭ 后端开发提问  1/2  × ╮   │ 已定位到路由配置。    │
│          │  ╰──────────────────────╯   │                       │
│ 设置     ├─────────────────────────────┴───────────────────────┤
│          │ 待处理 ③    问题    输出与交付    终端              │
└──────────┴─────────────────────────────────────────────────────┘
~~~

示意图表达区域关系。右侧卡片、问题卡片与底部面板分别控制展开状态。节点上的等待标记归属于节点，标签数字归属于工作流，底部待处理数字汇总当前工程。

## 2. 文档目录

### 2.1 操作与界面

| 主文档 | 类型 | 负责的内容 |
|---|---|---|
| [从启动到回看](guides/walkthrough.md) | 教程 | 用两条工作流演练并行、回答问题、查看子图和历史 |
| [画布与运行控制](guides/canvas.md) | 参考 | 工具栏、节点状态、并行锁定、结束后编辑及再次启动 |
| [侧卡与 Agent 过程](guides/inspector.md) | 参考 | 四个页签、单人和多人记录、折叠分组、实时滚动 |
| [提问、待处理与交付](guides/interactions.md) | 参考 | 问题卡、跨工作流排队、审批、异常及输出 |
| [工程终端与 Git 变更](guides/workspace.md) | 参考 | 交互终端会话、关闭与重连、目录变更清单 |
| [界面参考图与标注](guides/screenshots.md) | 参考 | 界面参考图及其对应的操作区域 |
| [工程工作台](guides/workbench.md) | 参考 | 欢迎页、工程外壳、侧栏与标签、资源库页面、设置、路由与键盘 |
| [工程与欢迎页](guides/projects.md) | 参考 | 工程目录、创建与打开、模板、本机状态、迁移与锁 |
| [从空白图到受审交付](guides/run-and-deliver.md) | 教程 | 文本流程、角色协作、审批、交付与技能使用 |
| [图标规范](reference/icons.md) | 参考 | 图标来源与使用约束 |

### 2.2 数据与执行

| 主文档 | 类型 | 负责的内容 |
|---|---|---|
| [单份资源与引用](backend/resources.md) | 参考 | 工程模板、资源身份、覆盖保存、权限与旧数据边界 |
| [模块与执行子图](backend/modules.md) | 参考 | 模块分类、子图导航、设计与编排两张真实执行图 |
| [运行生命周期与快照](backend/runs.md) | 参考 | 系统暂停与自动恢复、终止、检查点清理和历史只读判定 |
| [本地服务接口参考](backend/api.md) | 参考 | 请求、事件、响应字段与错误语义 |
| [后端设计](backend/backend-design.md) | 参考 | 进程、存储、持久化与执行目录 |
| [角色来源](backend/agent-prompt-sources.md) | 参考 | 实例所有权、系统消息与任务输入 |
| [模型配置](backend/deepseek-api.md) | 参考 | 模型协议与连接 |
| [架构与包分工](development/architecture.md) | 参考 | 跨包调用、节点选择、工作流调用与源码依赖 |
| [工程接入与接口边界](development/integration.md) | 技术参考 | 源码归属、接口语义、终端与 Git 清单职责、文档归属 |
| [工作台验收场景](development/acceptance.md) | 契约参考 | 前后端、并发、异常、安全和回归场景 |
| [测试策略](development/testing.md) | 参考 | 测试分层、命令、入口与覆盖边界 |
| [浏览器重连与状态合并](reference/browser-sync.md) | 参考 | 深链接、事件续接、流式片段与快照切换 |

### 2.3 阅读顺序

- [统一画布和运行时隔离](../.agents/notes/implemented/architecture/2026-12-19-unified-workbench.md)说明方案选择、真实备选、代价及既有决策的适用范围。
- 初次体验从教程开始，再按界面区域查阅对应参考。调整引擎时先读资源与运行文档，再读模块和接口。验收按场景编号定位相关章节。
- 本文档采用仓库 `docs/AGENTS.md` 的主文档归属和编号规则。包级用法从[包索引](../packages/README.md)进入各包 README 和专题。

## 3. 四个容易混淆的范围

| 范围 | 哪些内容属于这里 | 何时变化 |
|---|---|---|
| 工程 | 当前资源、工作目录、终端会话、待处理汇总 | 同工程内切换工作流时共享 |
| 工作流 | 编辑草稿、画布视角、当前运行、上一轮展示 | 同一工作流再次成功启动时切换运行 |
| 一次运行 | 启动时绑定的内容、子图、调用、问题、结果 | 仅随这次执行推进，结束后从历史只读查看 |
| 一次节点执行 | 所属图、节点、执行轮次、Agent 实例和工具调用 | 循环和并行调用各自记录，不按节点名称合并 |

## 4. 架构总览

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

编排 Agent 和编码 Agent 共用同一套 Agent 循环，各自持有独立上下文。执行子图和 `task.md` 都来自正式任务计划，编辑导出的文件不会改变调度。详见[工作流调用](development/architecture.md#3-工作流之间的调用)。

## 5. 按问题查阅

| 要查或更新的事实 | 主文档 |
| --- | --- |
| 画布阶段、运行控制、锁定与节点状态 | [画布与运行控制](guides/canvas.md) |
| 侧卡页签、过程分组、多人展示与流式阅读 | [侧卡与 Agent 过程](guides/inspector.md) |
| 问题卡、待处理、审批、输出与交付 | [提问、待处理与交付](guides/interactions.md) |
| 终端会话、Git 变更清单与空状态 | [工程终端与 Git 变更](guides/workspace.md) |
| 欢迎页、标签、资源库页面、设置与路由 | [工程工作台](guides/workbench.md) |
| 工程目录、模板、迁移与本机状态 | [工程与欢迎页](guides/projects.md) |
| 资源身份、保存、引用与数据边界 | [单份资源与引用](backend/resources.md) |
| 模块分类、子图导航与真实执行图 | [模块与执行子图](backend/modules.md) |
| 启动、系统暂停恢复、快照、归档与历史 | [运行生命周期与快照](backend/runs.md) |
| 请求字段、错误码与事件语义 | [本地服务接口参考](backend/api.md) · [浏览器重连与状态合并](reference/browser-sync.md) |
| 跨包调用、节点选择、工作流调用与源码依赖 | [架构与包分工](development/architecture.md) · [工程接入与接口边界](development/integration.md) |
| 单个包的公开用法、参数、限制和示例 | 从[包索引](../packages/README.md)进入各包 README 和专题 |
| 可重复的跨模块验收条件 | [工作台验收场景](development/acceptance.md) · [测试策略](development/testing.md) |
| 实测环境、结果和覆盖缺口 | [测试记录](../tests/README.md) |
| 设计依据、被放弃的方案与代价 | [决策笔记](../.agents/notes/) |

## 6. 内置工作流

[业务模块目录](../packages/workflow-modules/README.md#模块目录)列出公开端口和运行时状态。下表按任务顺序指向各模块维护的专题。

| 工作流 | 业务规则 | 输出与交付 |
| --- | --- | --- |
| [需求分析](../templates/workflows/requirement-analysis/workflow.json) | [主持式讨论](../packages/workflow-modules/docs/multi-agent-debate.md) · [审查与退回](../packages/workflow-modules/docs/requirement-analysis.md) | [规格版本与 Markdown](../packages/workflow-modules/docs/spec.md) |
| [群聊](../templates/workflows/group-chat/workflow.json) | [群聊](../packages/workflow-modules/docs/group-chat.md) · [主持式讨论](../packages/workflow-modules/docs/multi-agent-debate.md) | 公开记录与汇总结论 |
| [Agent 动态执行](../templates/workflows/agent-execution/workflow.json) | [Agent 执行](../packages/workflow-modules/docs/agent-execution.md) | 任务文档、总结、可执行子图、成员与图变更 |
| [任务执行](../templates/workflows/task-execution/workflow.json) | [任务计划](../packages/workflow-modules/docs/task-planning.md) · [工作树与独立审查](../packages/workflow-modules/docs/task-execution.md) | [受审文件](backend/api.md#10-仓库和受审文件) · [应用到当前分支](backend/api.md#11-应用到当前分支) |

工程工作台的组合操作见[工程工作台](guides/workbench.md)，端到端验收见[工作台验收场景](development/acceptance.md)；运行模板与资源准备见[从启动到回看](guides/walkthrough.md)。
