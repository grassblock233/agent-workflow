---
description: "创建独立的 Agent 实例，驱动模型调用、工具批次、等待和恢复。"
kind: "package-reference"
---

# @weave/agent-node

## 概述

宿主设置 `requireFinalText` 后，终结响应仅收集公开文本块，无正文时以同一调用补写一次。检查点的 `finalizing` 标志使恢复后的请求和调度都禁用工具。

`@weave/agent-node` 驱动一个 Agent 实例完成连续的模型请求、工具批次和等待恢复。调用方负责提供模型、工具、授权与存储。独立运行不需要 HTTP、图引擎或数据库。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 创建和调用

下例使用固定响应，只有一个业务步骤。`invoke` 创建调用，`advance` 推进至等待、暂停或终态。再次推进用原调用 ID。

```ts
import { createInstance, invoke, advance, dispose } from '@weave/agent-node';
import { createClient, deepseek } from '@weave/llm-api';
import { Registry } from '@weave/tool';

const client = createClient(deepseek('fixture', 128000, 65536), {
  transport: async () => ({
    choices: [{ message: { content: '拒绝全空格标题' }, finish_reason: 'stop' }],
  }),
});
const agent = createInstance('review', {
  name: '审查者', systemPrompt: '检查标题边界条件', tools: [],
}, client.model);
const invocation = invoke(agent, '保存前先去掉首尾空格，还缺哪条规则？');
const result = await advance(agent, invocation.id, {
  client, tools: new Registry(), stream: false,
});
console.log(result.status, result.output?.text);
await dispose(agent, 'review');
```

### 角色模板与临时定义

`resolveDefinition(source, catalog)` 从宿主提供的角色目录选取定义。模板来源使用 `{type: 'template', templateId: 'tester', overrides: {parallel: 4}}`。覆盖项按顶层字段替换，结果经深复制，原模板不变。不存在的名称报 `UNKNOWN_AGENT_TEMPLATE`。临时来源使用 `{type: 'temporary', definition: {name: '测试员', systemPrompt: '核对边界条件'}}`，不会写入目录。

[Core](../core/README.md) 在启动时固定可用目录。例如运行启动时测试角色为 v2，运行期间发布 v3，同一运行新建的修复角色仍从原目录解析。执行时继续核对授权。普通图节点的 `config.template` 或 `config.definition` 由宿主解析，和编排器传给 `resolveDefinition` 的来源结构分开。

工具批次完成后，Agent 在写入工作上下文前检查每条模型可见结果。单条正文按 JSON 转义后的长度最多保留 32,000 个 UTF-16 代码单元，并按本次输入预算的一半估算整批可用字符，均分给各调用。超限时保留截断标记、调用引用和前缀，极小预算下仍保留标记。原始结果保存在调用轨迹中。需要完整内容时，缩小读取范围或使用工具自身的分页参数。

### 绑定校验

| 定义字段 | 约束与默认行为 |
| --- | --- |
| `name`、`systemPrompt` | 均非空，名称、描述和标签可用于角色检索。具体任务由 `invoke` 传入 |
| `model`、`maxOutput`、`temperature` | 宿主解析模型引用。输出默认使用模型上限，可降低。温度须为有限数 |
| `tools`、`optionalTools` | 必需工具缺失时拒绝绑定，可选工具仅绑定存在的名称。不支持工具的模型不能搭配必需工具 |
| `enableFinishTask` | 默认开启，模型支持原生工具时提供 `finish_task` |
| `parallel` | 正安全整数，工具并行默认 8 |
| `resultBudget` | 每份助手响应的工具结果预算，默认 100,000 个 Unicode 码点，允许非负安全整数 |
| `context` | [上下文策略](../context/README.md)，可调整窗口、压缩触发比和总结重点 |
| `inputs` | 外部输入端口声明：名称、类型（String/Number/Boolean/JSON/File/Directory）、必填、说明和默认值；名称唯一 |
| `outputs` | 命名输出声明：名称、类型、必填、说明和种类（reply/text/json/files/plan/worktree）；不能使用保留名 `text`/`data` |
| `agentManage` | 是否声明成员管理能力；正式运行于成员管理作用域时由宿主绑定成员管理工具，见 [Core 成员管理](../core/README.md#成员管理动态执行与图编辑) |
| `graphEdit` | 是否声明子图编辑能力；正式运行于图编辑作用域时由宿主绑定 `read_graph` 与 `edit_graph` |

`createInstance` 复制定义和模型。独立宿主可预先调用 `binding(definition, model, tools)` 验证。`advance` 在运行时重新绑定，并检查模型来源。宿主可用 `Bindings.progress` 接收增量，并用 `Bindings.afterRequest` 在每次请求结束时收尾，包括请求抛错的情况。`Bindings.additionalTools` 是宿主为当前调用注入的工具名称，也必须在注册表内。显式空工具列表不移除这些协作工具或内置完成工具。

声明 `outputs` 的角色必须有可用的 `finish_task`（模型支持工具且 `enableFinishTask` 未关闭），否则绑定报 `OUTPUTS_REQUIRE_FINISH_TASK` 或 `TOOLS_NOT_SUPPORTED`。`agentPorts(definition)` 给出节点端口：有自定义输入时不再提供默认 `task` 输入；有自定义输出时输出为 `text` 加各命名输出，未声明输出时保留 `text`/`data`。自定义输入的必填/默认值规则与图端口一致；默认 `task` 输入在缺少任务文本时由宿主报 `MISSING_REQUIRED_INPUT`。

宿主可在 `Bindings.beforePrepare` 中在每次新模型请求前注入外部事件，`prepare` 只消费本次携带的事件；`Step.injections` 保存当次实际注入的事件副本，供宿主写入运行快照。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实例、调用与检查点</summary>

| 层级 | 保存的内容 | 复用边界 |
| --- | --- | --- |
| `AgentDefinition` | 职责、模型引用、工具名和策略 | 同一份配置可创建多个实例 |
| `Instance` | `scope`、定义副本、模型、工作上下文、注入与调用列表 | 再次点名原实例延续历史。两个同模板实例不共享历史 |
| `Invocation` | 当前任务、步数、请求、待决控制、业务提交和结果 | 同一时刻只有一个未结束调用 |
| `Step` | 逻辑请求 ID、类型、耗时、响应和工具批次 | 业务步骤可含多个工具。总结请求独立记录且不计步 |

`invoke` 只接受 `idle` 实例，拒绝空任务和重复 ID。调用处于 `running`、`paused` 或 `waiting` 时实例为 `busy`，并行调用或重复进入推进循环会报 `INSTANCE_BUSY`。已结束的调用再次交给 `advance` 只返回原结果。

```mermaid
flowchart TD
    A[创建调用] --> C[组装输入并请求模型]
    C -->|中断| R[保留片段和原因]
    R -->|明确重发| C
    C -->|完整响应| D{包含工具调用吗}
    D -->|否| E[自然完成]
    D -->|是| F[执行当前批次]
    F -->|等待| G[保存原步骤及已完成项]
    G -->|恢复| F
    F -->|收齐结果| H[按调用 ID 回填并检查业务阻塞]
    H -->|唯一完成工具成功| I[显式完成]
    H -->|继续| C
    H -->|阻塞| J[返回 blocked]
```

### 恢复与取消

`save` 同步保存实例及其所属模块的继续位置，工具派发期间优先调用 `host.save`。跨进程恢复需要重新注入客户端与回调，不能只保存调用 ID。`waits(invocation)` 返回本次控制请求或待结算工具。`host.settle` 处理原工具等待，`decide` 处理下表的控制请求。

| 等待原因 | 恢复方式 |
| --- | --- |
| `model_interrupted` | `'retry'` 保持额度重发，`{output: 16384}` 调整本次调用剩余步骤的输出预留，`'end'` 以原原因失败 |
| 工具审批 | 按原目标重新核对权限，审批只决定该操作能否执行 |
| 业务提问、子调用、外部效果核对 | 结算原工具，不重放已完成项 |

例如同一步依次读取文件、询问空标题规则、写入说明。提问时保存读取结果和尚未执行的写入参数。回答后先结算提问，再按原参数和当前授权处理写入。若写入内容取决于回答，模型须在收到回答后的新步骤发起写入。

步骤数用于记录调用过程。旧定义中的 `maxSteps` 会被忽略。旧检查点已有的步骤上限待办仍可作答，选择继续后沿原调用推进。

宿主可使用 `Bindings.additionalTools` 与 `Bindings.environment` 提供当前调用的权限和环境说明。画布记忆工具由宿主随授权连线挂载，角色的 `tools` 和 `optionalTools` 不接受记忆工具名。

业务请求使用 `agentPrompt` 从角色原文和最终绑定工具组装系统消息，规则见[角色与输入](../../docs/backend/agent-prompt-sources.md#2-系统消息组装)。

### 模型中断

`requireFinalText` 要求最后一条回复包含正文。启用 `recoverContext` 时，即使要求正文，本地容量不足也进入中断待办。未启用时，要求正文的调用在本地容量不足时报 `INPUT_CONTEXT_EXCEEDED`。

业务输出截断、断流、供应商失败、未完成请求的检查点或容量不足都可能触发 `model_interrupted`。记录原请求、可见片段、角色、额度和已上报用量。明确超窗后只尝试一次强制压缩，输入确实缩小且符合预算才自动重发。再次超窗转交用户。取消不产生中断待办。

显式重发以最近完整步骤重新组装输入，按调整后的额度重算预算，使用新 ID 并通过 `retryOf` 关联上次请求。旧片段不能拼成工具参数。新业务请求另计一步，网络退避、总结、工具等待和恢复不加步。

`cancel` 将未执行且没有意图的工具记为取消，保留已有结果。结果齐全时补齐消息配对。调用终态为 `completed`、`failed`、`cancelled` 或 `blocked`。有未决意图或未被接纳的工具批次时实例进入 `faulted`，否则回到 `idle`。`dispose` 核对作用域，取消当前调用并等待传入的清理函数，确认后为 `disposed`，未确认则为 `faulted`。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [上下文](../context/README.md)负责输入估算、摘要和按 ID 配对。[工具执行器](../tool/README.md)负责并行分组、审批和模型可见结果。
- [本机 Shell](../tool-shell/README.md)按实例管理进程。等待用户期间保留后台进程。退出事件用 `enqueue` 按 ID 登记，下一次请求再交付，不主动唤醒实例。
- [业务模块](../workflow-modules/README.md)负责复用主持人、提交规格和判断交付资格。

-----

<a id="model-experience"></a>
## 模型体验

### 完成方式与业务提交

| 最后一步 | 对调用的影响 |
| --- | --- |
| 正常正文且没有原生工具调用 | `completion: 'natural'` |
| 唯一工具为成功的 `finish_task({})`，可附正文 | `completion: 'explicit'`，不再请求收尾回复 |
| 唯一工具为成功的 `finish_task({outputs})`，提交全部必填命名输出 | `completion: 'explicit'`；`output.data` 含 `output:<name>` 槽位，供宿主映射到命名端口 |
| 写入、完成、读取混合调用，或同时两次完成 | 完成项返回 `FINISH_MUST_BE_ONLY_CALL`，其余操作按规则处理 |
| 文字中提到完成工具或计划提交 | 按正文处理，不产生相应工具的业务效果 |

`output.text` 只取最后一次正常响应的正文，显式完成时可为空。`output.data` 按槽位收集 `commit(invocation, slot, key, value)` 的值。重复使用同一槽位和操作键返回已保存结果，换键再次提交报 `ALREADY_COMMITTED`。

`finish_task` 接受可选 `outputs` 对象；每个键必须已在定义中声明，否则返回 `UNKNOWN_OUTPUT <name>`。缺少必填输出时返回 `MISSING_REQUIRED_OUTPUT <name>`，不结束调用；模型可以只补交缺少的输出，也可以用相同值重交全部输出。未提交的必填输出不会补空值：宿主映射后由节点输出校验报缺项。`agentOutputs(definition, text, data)` 按该规则把 `output:<name>` 槽位映射为命名输出。

例如 `finalize_plan` 成功后发生断流，提交记录仍存在，原调用尚未完成。恢复后无需重新提交。反过来，仅回复“计划已提交”可以自然结束，但没有可供下游消费的正式计划。节点输出还需通过[图引擎](../workflow/README.md)的端口校验。

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制

本包不调度其他节点，不自动去重模型新发起的同参数调用。宿主负责向在途请求传递 `host.signal`、清理所属进程、核对外部效果及复核权限。取消无法撤销已经写入的文件和 Git 提交。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>源码与回归场景</summary>

[公开入口](src/index.ts)包含定义解析、循环和回收。[步骤测试](tests/loop.test.ts)覆盖混合完成、连续超窗、重发和取消。[跨包测试](../../tests/integration/agent.test.ts)验证实例隔离、审批和提问。可从仓库根目录执行以下命令。

```sh
node --import tsx --test packages/agent-node/tests/*.ts tests/integration/agent.test.ts
```

</details>

## 能力字段与按步骤工具

`AgentDefinition` 可选保存 `skills` 与 `mcp` 绑定，创建实例时由宿主解析并保存在 `Instance.capabilities`。`Bindings.toolNames` 在每个业务步骤前返回额外的工具名集合，`Step.toolNames` 持久化该映射；未提供该回调时沿用 `additionalTools`。恢复待处理批次时按 `Step.toolNames` 重建同一批工具，新步骤再按当前实例状态重新计算可见工具。这样加载器工具在成功加载后可以让业务工具在下一轮出现，同时不会把未授权工具暴露给模型。
