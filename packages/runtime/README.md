---
description: "注册并执行节点处理器，提供 Agent 调用宿主、成员、记忆、图编辑与运行投影。"
kind: "package-reference"
---

# @weave/runtime

## 概述

[外部操作核对](src/reconciliation.ts)根据已保存的意图与最新凭证限制人工选择。Agent 收到跳过或重试决定时，原操作仍缺少实测结果，不能作为通过验收的证据。选项与检查点字段见[服务 API](../../docs/backend/api.md#7-外部操作核对)。

[受审记录投影](src/projection.ts)按运行、帧、编排节点与当前候选核对身份。根输出可自由组合文本。交付以执行帧出口核验的记录为准，整次运行成功后才可用。

运行轨迹将任务板中的合并、工作树移除和保留结果投影为 `team.git`，保留操作标识、时间、编排实例、执行槽和团队代次。父节点按执行槽读取这些记录，团队视图按代次筛选。宿主操作不计入模型调用。

[团队执行](../workflow-modules/src/team/execute.ts)按根运行、帧与编排节点复用编排器。后续调用按原实例模型核查可用性。成员使用单独实例，调用前按当前分派装配工具，收件箱在模型准备材料前投递。

特殊模块按处理器名称绑定，工程同名资源不能替换它。普通角色和讨论角色未指定模型时使用工程默认模型。

普通 Agent 可按同一运行、帧和节点保留对话，默认每轮新建实例。每次调用按节点端口组织材料，绑定当前角色和模型，按调用路径加载技能。终结正文规则见[运行输入](../../docs/backend/agent-prompt-sources.md#3-运行输入)。

`@weave/runtime` 是节点执行环境：为[图引擎](../workflow/README.md)注册内置节点、Agent 与业务模块处理器，运行 Agent 循环与工具批次，管理成员作用域、画布记忆池、运行中图编辑和工具授权，并把内部运行状态投影成公开视图。它只依赖底层运行组件，不导入 [Core](../core/README.md)、[Projects](../projects/README.md)、HTTP 或 DAO；应用级事务、调度、恢复位置与持久事件由 Core 负责。

## 目录

- [使用本包](#使用本包)
- [宿主接口](#宿主接口)
- [职责与依赖](#职责与依赖)
- [开发备注](#开发备注)

## 使用本包

```ts
import { handlers, types, toolLibrary } from '@weave/runtime';

const catalog = {
  providers: [],
  models: [],
  workspaces: [],
  'agent-templates': [],
  workflows: [],
};
const describe = handlers(catalog, {});
console.log(types({}).length, toolLibrary().tools.length, typeof describe);
```

包入口 [index.ts](src/index.ts) 提供处理器注册与静态校验（`handlers`、`checkGraphMode`、`types`、`Extensions`）、调用与递归解析（`moduleGraphOf`、`modulePortsOf`、`compileWorkflow`）、工具目录与提示词预览（`toolLibrary`、`promptPreview`）、Agent 任务拼装（`agentTask`）以及纯目录查询（`builtins`、`item`、`resolveModel`）。

## 宿主接口

原子模块只透传宿主明确声明的纯计算恢复能力。普通讨论、模型和工具不能通过[节点重试](../../docs/backend/runs.md#24-失败节点保留与重试)重放。

[判断器](src/judge.ts)依据模型能力选择是否请求原生 JSON 对象，用 Context 估算当前材料的输入预算，使用模型客户端发起独立无工具调用。格式失败次数和裁决结论按执行槽保存，继续时读取已提交结果。规则见[判断请求](../../docs/backend/agent-prompt-sources.md#21-判断请求)。

`compileWorkflow` 根据工程目录展开[文本图](../../docs/backend/modules.md#4-文本图边界)的内联实例和工作流引用。独立工具的 `config.params` 逐参数指定 `literal` 或 `edge`。处理器通过图引擎的共享参数规则生成文本输入并转换参数，执行器仍检查完整参数、策略与目标。独立文件节点使用[文件工具的完整文本模式](../tool-file/README.md#读取文件)，Agent 保留分页和补丁语义。

Core 作为宿主从 `@weave/runtime/host` 读取运行内部状态与投影函数：`Runtime`、`Limiter`、`Job`、`Config`、`allSlots`、`definition`、`modelFor`、`getWorkspace`、`evidence` 以及 `snapshot`、`summary`、`trace`、`canReconcile`、`reviewedDelivery`、`graph`。[包边界测试](../../tests/integration/package-boundaries.test.ts)只允许 Core 跨包导入该子路径。

`Config` 接收宿主的能力适配：`library` 只提供密钥列表、当前工作区、当前供应商与凭据查询；`notify` 只发布运行瞬时通知；`limit`、`locks`、`shutdown` 由宿主创建并在运行间共享；`client`、`worktrees` 可注入离线模型与工作树目录。派发模型请求、执行工具、访问工程与应用 Git 结果时，Runtime 通过 `library` 核验当前工作区、供应商与授权，不把凭据写入运行状态。

## 职责与依赖

| 模块 | 职责 |
| --- | --- |
| [runtime.ts](src/runtime.ts) | 运行宿主与实例调用、工具绑定、成员与分派、记忆池、检查点回调、图编辑 |
| [handlers.ts](src/handlers.ts) | 节点处理器注册与校验，复用工作流、Agent、工程模块与业务模块适配；内部设计与编排阶段不能作为公开节点导入 |
| [base-nodes.ts](src/base-nodes.ts) | 输入、模板、分支、合并、循环与提问等基础节点 |
| [agent-helpers.ts](src/agent-helpers.ts) | Agent 任务与附加输入拼装 |
| [calls.ts](src/calls.ts) | 工程模块与工作流调用按当前定义解析、标签与递归检查；不按旧实现版本解析 |
| [tool-library.ts](src/tool-library.ts) | 工具目录、分组与提示词预览，业务工具定义来自 Workflow Modules 公开子路径 |
| [graph-tools.ts](src/graph-tools.ts) | `read_graph` 与 `edit_graph` 工具实现 |
| [memory/](src/memory/) | 记忆授权、提示词与读写工具；池状态随运行检查点保存 |
| [projection.ts](src/projection.ts) | 从任务板核对受审候选，将 Job 投影为带端口显示名称、回边计数和历史槽的公开帧、快照、摘要、轨迹与交付视图；归档后使用冻结的公开轨迹、用量与能力摘要，并给出 `archive` 状态 |
| [catalog.ts](src/catalog.ts) | `builtins`、`item` 与 `resolveModel` 单一实现，供 Runtime 与 Core 共用 |

本包依赖 `contracts`、`workflow`、`workflow-modules`、`agent-node`、`tool` 及工具包、`system-prompt`、`llm-api`、`log`。节点处理器由 Core 传给 `createWorkflow`；Runtime 只注册与执行处理器，不持有调度队列或数据库事务。

## 开发备注

<details>
<summary>验证方式</summary>

[Agent 任务测试](tests/agent-helpers.test.ts)与[记忆测试](tests/memory.test.ts)是脱离 Core 的执行单元测试；运行、恢复、审批与记忆池的跨包场景见[本地服务集成](../../tests/integration/service.test.ts)与[记忆池集成](../../tests/integration/memory-pools.test.ts)。可从仓库根目录执行 `node --import tsx --test packages/runtime/tests/*.test.ts`。

</details>

## 能力宿主接口

Runtime 暴露 `CapabilityHost` 窄接口（`prepare`、`tools`、`visible`、`policy`、`release`）。Core 通过 `Config.capabilities` 注入实现：`prepare` 在创建角色实例时固定技能与 MCP 快照，`tools` 提供技能、加载器与 MCP 业务工具，`visible` 按实例已加载状态返回下一步可见工具名，`policy` 决定外部工具的有效授权并把结果交给统一审批，`release` 回收实例连接。Runtime 把可见工具名写入每个业务步骤，恢复未结批次时按原标题映射重建工具；`Instance.capabilities` 保存已加载集合与固定内容，旧检查点缺少该字段时按空能力读取。模型不支持工具时，固定技能作为文本材料交付，其余必需能力由宿主报告错误。设计取舍见[技能与 MCP 决策](../../.agents/notes/)。

独立提问和确认均返回 `answer` 文本。确认输出所选按钮的显示文字。

独立审查的 `candidate_diff` 依照当前文件读取策略执行，受控验证命令沿用 Shell 审批。
