---
description: "校验工作流定义，调度节点、分支和子图并从检查点恢复。"
kind: "package-reference"
---

# @weave/workflow

## 概述

处理器返回 `return` 时，引擎校验当前节点位于指向指定目标的唯一回路中，保存阻塞原因并重新建立体内执行槽。

`supervisor` 至少接收一项必填文本，允许自定义端口名。编排器输出 `text`。宿主可通过 `exitHandler` 为执行帧提供出口处理函数，等待同帧非出口节点完成或跳过，处理成功后才发布出口结果。文本图的出口和拼接节点在运行图中保存端口声明顺序 `order`。

文本图允许同帧记忆授权。注释不参与调度，提问和人工确认由宿主等待并返回文本。

`discussionPorts` 为特殊模块提供文本端口。主持人使用 `followRole` 或 `model`，受邀角色使用 `participantFollowRoles` 或 `participantModels`，同一位置禁止同时配置两种来源。需求预设接收简报和可选反馈，审查团接收材料和可选审查要求。

`constant` 没有输入端口，从 `value` 原样输出 `config.value` 字符串，不解析模板占位符。

普通 Agent 使用 `mode: "normal"` 和有序文本输入，输出固定为 `text`。角色与模型由运行宿主解析。

纯 TypeScript 图引擎，负责校验定义、调度节点、管理子图和恢复运行。宿主提供处理器注册表、记录类型检查器与存储。只用内置节点即可独立运行，无需模型、业务模板或数据库。

## 目录

- [使用本包](#使用本包)
- [图定义与连线](#图定义与连线)
- [调度与恢复](#调度与恢复)
- [理解实现](#理解实现)
- [开发备注](#开发备注)

## 使用本包

### 文本图

[文本图样例](tests/fixtures/text.json)可以直接在内存中运行。浏览器可从 `@weave/workflow/graph` 导入 `prepareTextGraph` 校验定义。默认按运行条件检查，第三个参数传 `'draft'` 可检查缺线草稿，允许读写文件节点的固定路径暂为空串。执行前必须按运行条件重新编译。端口和调用规则见[文本图边界](../../docs/backend/modules.md#4-文本图边界)。

```ts
import { readFileSync } from 'node:fs';
import { createWorkflow, prepareTextGraph, textHandlers } from '@weave/workflow';

const source = JSON.parse(readFileSync('packages/workflow/tests/fixtures/text.json', 'utf8'));
const { graph, input } = prepareTextGraph(source);
const run = await createWorkflow({ handlers: textHandlers() }).start(graph, input);
console.log(run.root.output?.result); // 默认|正文
```

普通 Agent 的 `keepContext` 控制反馈后是否沿用实例，独立审查禁止启用。

文本图中的判断 Agent 由宿主提供执行处理器，分支端口和[二元条件](../../docs/backend/modules.md#41-二元条件和回边)相同。调用工作流时，把 `workflows` 映射传入第二个参数。使用独立工具时，编译和 `textHandlers(bindings, invoke)` 共用宿主固定的 `bindings.tools` 声明。只登记可独立调用的工具。浏览器与运行宿主用 `textParameters(name, schema)` 从工具声明生成同一份参数规则。宿主在 `invoke` 内核验权限、处理取消和外部操作回执，成功返回文本，失败抛错。缺少调用宿主时工具节点失败。示例见[文本图测试](tests/text-graph.test.ts)。

### 最小图

```ts
import { createWorkflow, memoryStore } from '@weave/workflow';

const engine = createWorkflow({
  handlers() {
    throw Error('UNKNOWN_HANDLER');
  },
  store: memoryStore(),
});
const run = await engine.start(
  {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'out', type: 'end', config: { inputs: { task: 'String' } } },
    ],
    edges: [{ kind: 'data', from: ['in', 'task'], to: ['out', 'task'] }],
  },
  { task: '检查标题' },
);
```

公开定义先由 `prepareTextGraph` 生成执行图和入口默认值。下例所用的引擎输入仅供内部调度，服务启动接口不接收该参数。

运行完成后，`run.root.output` 中的 `task` 为“检查标题”。`start` 合并了创建与推进。若需先登记运行，再由宿主决定启动时机，可分开调用 `create` 和 `pump`。`memoryStore()` 只在当前进程保存快照，`load` 返回副本。跨重启恢复需要持久存储，参见 [DAO](../dao/README.md)。

```mermaid
flowchart LR
    T[JSON 模板] --> V[校验并复制当前图]
    R[注册表] --> V
    V --> S[选择就绪节点]
    S --> N[调用处理器]
    N -->|完成| O[校验并发布输出]
    O --> S
    N -->|等待| P[保存继续位置]
    P -->|收到结果| S
    O --> E[结束]
```

## 图定义与连线

### 定义和校验

`Graph` 只接受 `nodes` 和 `edges`。节点包括稳定的 `id`、`type`、`config` 和可选的 `label`。坐标与折叠状态另存。模板保存定义，运行保存固定的图、展开版本和节点状态，调用轨迹记录模型步骤、工具和公开发言。重复点名不会向模板添加节点。

| 节点 | 配置与行为 |
| --- | --- |
| `start` | 唯一入口，`outputs` 声明运行输入 |
| `end` | 至少一个出口，`inputs` 声明要收集的结果 |
| `condition` | `inputs`、`predicate` 指定输入与判断规则，透传输入并输出 `result: Boolean` |
| `subgraph` | `config.graph` 内联子图。各出口必须公开相同结构 |
| `agent` | 宿主解析角色、模型与工具，管理实例和调用 |
| `tool` | 宿主校验工具及参数，执行前复核授权 |
| `module` | 内置特殊模块由宿主提供可恢复的业务处理器；工程模块图由宿主解析为可编辑子图并展开，图只读取公开输出 |
| `call` | 调用同工程目标工作流的当前保存内容；公开端口来自目标图入口/出口，展开子帧并在完成后发布结果 |

后三类由 `handlers(node)` 解析，返回端口、可选的表单和校验函数，以及 `execute`。节点不再选择处理器实现版本；配置携带 `implementation` 时返回 `INVALID_VERSION`。`execute` 返回 `expand` 的节点在子帧结束后由引擎发布子帧输出：`subgraph` 固定如此，其他节点由处理器在描述中设置 `auto: true` 启用；未设置 `auto` 的模块仍手动管理自己的 child 帧。`call` 与工程模块 handler 设置 `auto`，内置 task-execution 等保留原有手动机制；启动前检查调用环，不在图引擎内部递归展开。下面的 [Core](../core/README.md) 示例使用当前角色目录中的 `analyst` 与默认模型，`tools: []` 清空角色的常规工具列表。

```json
{
  "nodes": [
    {"id":"in","type":"start","config":{"outputs":{"task":"String"}}},
    {"id":"read","type":"agent","config":{"template":"analyst","tools":[]}},
    {"id":"out","type":"end","config":{"inputs":{"answer":"String"}}}
  ],
  "edges": [
    {"kind":"data","from":["in","task"],"to":["read","task"]},
    {"kind":"data","from":["read","text"],"to":["out","answer"]}
  ]
}
```

将分析节点换成 `multi-agent-debate` 时，把 `task` 接到 `goal`，将 `discussion` 接到类型为 `JSON` 的出口。图不会自动把结构化结论转成字符串。

### 连线约束

- `data` 以 `[节点 ID, 端口名]` 为端点，既传值又建立依赖。输入有且只有一个来源，可选输入可以不接。`String`、`Number`、`Boolean`、`JSON` 和宿主注册的业务类型去掉可选后缀 `?` 后必须相同。
- `control` 以节点 ID 为端点，只决定执行资格。两类普通边的 `when` 只允许从条件节点发出。条件使用 `eq ne lt lte gt gte contains exists` 及 `and or not` 组合。大小比较只接受数字。`lt`、`lte`、`gt`、`gte` 在定义校验时要求内置输入端口为 `Number` 或 `JSON`、比较值为数字。业务类型的实际值在运行时检查。`contains` 支持在 `String`、`File`、`Directory` 上查找子串，也支持 `JSON` 字符串和数组。缺少子谓词的组合报 `INVALID_PREDICATE`；`eq`、`ne`、`contains` 也拒绝与 `String`、`Number`、`Boolean` 等内置类型明显不符的常量，错误为 `INVALID_CONDITION_TYPE`。
- 校验拒绝重复 ID、悬空端口、类型冲突、不可达节点和普通环，并拒绝同一来源、目标和分支条件的重复 `control` 边（`DUPLICATE_EDGE`）。嵌套错误带父节点路径。图中不得传递活实例、密钥、脚本、函数或进程句柄。运行时缺少必需值分别报告 `MISSING_REQUIRED_INPUT` 或 `MISSING_REQUIRED_OUTPUT`。

`memory` 是画布记忆池到 Agent 专用端口的授权边，允许一个 Agent 分别访问多个池。池节点的输入和业务输出为空，创建帧时初始化为已完成槽。授权边不参与拓扑、调度、分支和反馈。相同池到同一 Agent 只能连一次，连接到同一个 Agent 的池名经首尾去空白及 NFC 后须互异。编辑器从浏览器可用的 `@weave/workflow/graph` 入口复用授权边校验。

### 反馈回路

只有 `feedback` 边可以返回普通边构成的祖先节点。每个来源条件只允许一条反馈边，其他出边的 `when` 必须与它相反。文本图的回边以判断器的 `yes` 或 `no` 为来源，只覆盖目标的一个可选或带默认值的反馈口。内部 `map` 记录目标输入与分支输出的对应关系。换轮时先把该回路已用次数写入旧目标槽的 `feedbackUsed`，再更新帧计数，详见[运行快照](../../docs/backend/runs.md#2-启动与执行)。

```json
{"kind":"feedback","from":"check","to":"revise","when":false,"map":{"task":"text"}}
```

配置 `reviewConfirmation` 后，宿主先在判断槽收集决定，再恢复回边或重审。等待和计数见[运行快照](../../docs/backend/runs.md#2-启动与执行)。

首轮使用普通输入。循环体为从目标可达且可以到达判断器的节点交集。退回只重置体内节点，旧槽保存在 `history`。每条回边单独计数，默认自动退回 3 次，边上可设为 0。到限时保留判断结果，按原等待 ID 唤醒只许可一轮。检查点保留已用次数，恢复不重复判断。

## 调度与恢复

### 一次调度

1. `create` 校验并复制图和输入。`pump` 对同一根运行合并并发推进请求，推进到终态、暂停或无可派发工作。
2. 检查所有普通前驱。条件不匹配或控制前驱已跳过，目标也跳过。无条件数据边的来源若跳过，就忽略该边。全部路径跳过则传播跳过，否则检查必需输入。
3. 就绪节点先保存 `node.claimed`，再执行处理器。处理器把可序列化的继续位置写入 `slot.state`，用 `ctx.save` 提交安全点。返回 `waiting` 时必须列出非空、不重复的等待 ID，并释放计算名额；返回 `expand` 时版本须为正安全整数，返回 `drain` 时节点须位于当前子图且未失败、阻塞、取消、跳过或被替换。
4. 校验输出并同步调用 `store.save` 提交结果与事件。全部生效分支收尾且恰好一个出口生效时才完成运行。

例如 C 同时依赖 A、B。A 等用户时 B 可以先完成，C 仍等待 A。若 A 失败，停止新派发，记录在途任务的真实结果。正式业务阻塞可以交由父模块处理，模型断流或缺少输出不会自动触发重编排。

### 命令与事务

Agent、条件节点和声明 `recovery: 'pure'` 及 `executorVersion` 的模块支持[失败保留](../../docs/backend/runs.md#24-失败节点保留与重试)。Agent 沿用当前槽位的步骤记录。纯计算处理器只使用隔离副本，不得调用外部能力、等待交互或保存中间检查点。宿主先用 `retryTarget` 核验身份，事务内调用 `retry`，提交后才推进。

| 触发 | 宿主操作与恢复位置 |
| --- | --- |
| 提问、审批或点名结束 | 保存结果后按 ID 调用 `wake`，再 `pump`。重复通知不会重复领取 |
| 暂停与继续 | `command` 暂停根及所有子图的新派发。在途调用到达安全点，由宿主核验系统条件和人工保持后调用 `resume` |
| 取消 | 取消命令先登记状态，持久化宿主用 `afterCommit` 在事务成功后通知中断。内存宿主可直接通知。外部效果保留 |
| 服务停止 | `stopping` 阻止新派发，在途调用到达安全点后保存 `run.suspended` |
| 服务重启 | 读取快照后 `restore` 重查当前图树、释放旧领取，保留显式暂停和阻塞约束。未知外部效果交给宿主核对 |
| 浏览器重连 | 由宿主提供快照和事件补读，不改变调度状态 |

`wake` 只恢复原图的等待。每次新运行由宿主从当前定义建立新实例，不沿用旧运行的节点输出、待办或运行级授权。

### 动态版本替换

静态子图直接发布出口。动态模块返回 `expand`，一次交付整张图、输入、递增版本和可选的 `limit`。父节点让出名额，子图稳定后由父处理器读取 `slot.child`。旧图未稳定时禁止替换。换版后旧图标为 `superseded` 并存入 `past`，旧等待不能驱动新版。

### 帧策略与运行时图编辑

`expand` 结果可携带 `policy`，子帧保存为 `Frame.policy`，缺省时继承父帧；宿主据此在帧内限制成员管理范围、成员数、嵌套深度、模板与模型。`Frame.edits` 保存运行时图编辑记录，随运行快照持久化。

引擎返回的 `editGraph(run, frameId, operations, info)` 原子提交 `addNodes`、`updateNodes`、`removeNodes`、`addEdges` 与 `removeEdges`。`removeNodes` 只接受未执行或已跳过的节点，`updateNodes` 与增删连线的目标只接受未执行节点（或本次新增节点）；运行中、等待中、已展开、已完成节点和处于 `draining` 的帧都拒绝修改。候选图完成整图 `validate` 后才替换帧图：新增节点建立新槽位，移除节点删除槽位，已完成槽位保持不变，因此不会重放。每次成功编辑追加一条 `GraphEditRecord`（编辑者、节点槽、前后数量、增删改的节点与边）到 `Frame.edits`；失败不产生记录也不改变原图。编辑 API 只做引擎侧的结构与校验约束，节点/工具能力边界由宿主在调用前检查。

### 冻结后的收尾

子图阻塞后，父处理器可以返回 `drain` 并列出允许继续的已启动节点及收集节点；列表中的节点必须属于当前子图并处于可继续状态，其他等待保持不可唤醒。集合终结后，父处理器再次看到阻塞状态。参见[任务执行](../workflow-modules/README.md)对独立任务的处理。

### 检查点异常

调度期间 `store.save` 抛错会触发 `onCheckpointFailure` 并通知同根分支停止。`pump` 等待在途处理器退出，拒绝后续落盘，向宿主返回首次错误。宿主须丢弃这份运行实例，从最近提交的快照恢复。外部控制命令由宿主事务单独处理。

## 理解实现

<details>
<summary>源码入口与默认并发上限</summary>

[graph.ts](src/graph.ts) 定义图、端口、条件和校验规则。[index.ts](src/index.ts) 定义处理器结果、运行快照和调度循环。图引擎只控制根运行与子图的计算额度，其余限制由接入层分别设置。

| 范围 | 默认上限 | 管理方 |
| --- | ---: | --- |
| 活跃运行 | 4 | [Core](../core/README.md) |
| 每根运行计算节点 | 8 | `createWorkflow` 的 `concurrency` |
| 应用内在途模型请求 | 4 | [Core](../core/README.md) |
| 单批并行工具 | 8 | [Tool](../tool/README.md) |
| 单轮任务子图的活跃节点 | 4 | [Workflow Modules](../workflow-modules/README.md) |

</details>

## 开发备注

在仓库根目录运行 `node --import tsx --test packages/workflow/tests/*.ts`。[图引擎测试](tests/graph.test.ts)覆盖无模板运行、单名额恢复、双子图共享额度、反馈、失败顺序和取消，以及条件谓词、等待与扩展版本、drain 和配置项校验。
