# 后端 API 参考

本文是后端接口契约的参考，面向调用本地 HTTP API 或直接装配 TypeScript 工作流宿主的维护者，说明请求路径、响应字段、错误状态和宿主公开行为。本文不重复业务阶段、恢复规则与权限边界，这些见[后端设计](backend-design.md)；模型接入细节见[DeepSeek API 接入参考](deepseek-api.md)。

## 1. 通用约定

服务监听 `127.0.0.1:$PORT`，以下路径均相对于 `/api`；路径段中的 ID 由调用方用 `encodeURIComponent` 编码。`/api` 只接受本机 Host（`localhost`、`127.0.0.1` 或 `[::1]`，可带端口）、同源 `Origin` 且非 `Sec-Fetch-Site: cross-site` 的请求，否则返回 `403`。

- 通过访问检查后，`/api` 响应带 `Cache-Control: no-store`。
- 非 `GET`/`HEAD` 请求必须声明 `Content-Type: application/json`，否则返回 `415`；请求体上限为 2 MB。
- JSON 解析失败返回 `400`，请求体超限返回 `413`。
- 未注册的 `/api` 路径返回 `404 {error:"接口不存在"}`；错误响应统一为 `{error}`，4xx 使用具体消息，`500` 只返回通用文案。
- 运行 `status`、`phase` 与 `round` 的含义见[后端设计 §2.3](backend-design.md#23-状态轮次和图版本)；本文只描述接口形状。

## 2. 工作区与规格

| 请求 | 成功响应与约束 |
| --- | --- |
| `GET /workspaces/directories?path=…` | `200 {path,parentPath,directories}`；省略 `path` 时列出主目录，其 `parentPath` 为 `null`。`directories` 是按名称排序的 `{name,path}` 数组，不包含文件、链接或文件内容。`path` 必须是服务主目录内的相对路径；无效路径、符号链接或目录联接返回 `400`，目录不存在返回 `404`，无权限访问返回 `403`。 |
| `POST /workspaces` | 请求 `{path}`，`path` 为空字符串时绑定服务主目录；返回 `201 {workspaceId,path,gitReady}`，响应 `path` 是规范绝对路径，同一目录重复绑定返回同一 `workspaceId`。空目录也可绑定；`gitReady` 由只读探测得出，仅表示路径是可发起执行准备的 Git 工作树根目录，不保证已有基线或可通过[后端设计 §2.2](backend-design.md#22-任务执行)的配置与状态检查。路径无效或越界返回 `400`，目录不存在返回 `404`。 |
| `GET /workspaces/:id` | `200 {workspaceId,path,gitReady}`；只读探测语义同绑定。未登记、目录不可访问或目录身份变化时返回 `409`。目录不可用时，仍可读取已保存的运行记录。 |
| `POST /workspaces/:ws/specs` | 请求 `{markdown}`，返回 `201 {specRef:{specId,version}}`；每次导入生成新的 `specId`，`version` 固定为 `1`，不要求先运行需求分析。正文的 BOM 在登记前去除；空正文、非文本或包含 NUL 的正文返回 `422`；未登记工作区返回 `404`。 |

## 3. 图版本

| 请求 | 成功响应与约束 |
| --- | --- |
| `POST /workspaces/:ws/workflows` | 请求 `{specRef}`，从已登记的规格生成执行图，不启动业务运行。返回 `201 {graphVersion,diagram,positions,paths,revision,checks}`；规格不存在返回 `404`，正文与登记摘要不符返回 `409`，`specRef` 无效或模型结果不满足编排契约时返回 `422`。 |
| `GET /workspaces/:ws/graph-versions/:id` | `200 {diagram,positions,paths,revision,checks?}`。`paths` 将节点 ID 映射到工作区相对文件路径，`revision` 是物化布局与节点文件的内容摘要。可同时传入查询参数 `specId` 和 `specVersion` 检查恢复的执行图与规格是否匹配；两者必须同时提供，只给一个返回 `422`。该工作区下未登记的版本返回 `404`，规格摘要不匹配返回 `409`。`checks` 仅在有记录时返回。 |
| `POST /graph-versions` | 提交 `nodes,edges,agents,maxRoundsPerTopic` 和可选 `positions`，另选一种基线：`{sourceRunId,sourceRevision}`（数字运行修订），或 `{workspaceId,sourceVersion,sourceRevision}`（文件摘要）。返回 `201`，形状同生成图响应，但 `checks` 仅在有记录时返回。`sourceRunId`、`workspaceId` 或 `sourceVersion` 缺失或类型不合法返回 `422`，`sourceRevision` 与实际不符返回 `409`，未知运行或版本返回 `404`；未知角色、失效引用、任务成环、重复连线或缺少强制关口返回 `422`。 |

## 4. 运行与任务

| 请求 | 成功响应与约束 |
| --- | --- |
| `POST /runs` | 请求顶层含 `workspaceId,kind,input`，可选 `graphVersion,graphRevision`。分析的 `input` 为 `{text,autoExecute?}`（省略时不联动）；执行的 `input` 为 `{specRef}`。返回 `202 {runId,status,graphVersion}`，表示已接受调度，不代表基线准备已通过或已经交付。非法 `kind`、`input`、`text`、`autoExecute` 或 `specRef` 返回 `422`；未知工作区或图版本返回 `404`；需要 Git 但未识别为工作树根目录、图文件修订不匹配，或绑定规格摘要的图与启动规格不匹配时返回 `409`。`graphRevision` 只对已物化的 `graphVersion` 有效，使用内置或默认图时携带它会返回 `409`。启动及运行内准备条件见[后端设计 §2](backend-design.md#2-业务运行)。 |
| `GET /analysis-sessions` | `200 [{workspaceId,path,runs:[{id,text}]}]`；只列需求分析会话，新的会话在前。已删除任务和找不到工作区记录的运行不返回。 |
| `GET /tasks` | `200 [{runId,kind,workspaceId,workspacePath,title,phase,status,done}]`。按任务起始运行倒序排列，排除已删除任务和作为交接子运行的执行运行；分析任务用交接运行的阶段和状态展示进度，独立执行单列。只有进入 `delivered` 且状态为 `completed` 的执行将 `done` 标记为 `true`。 |
| `DELETE /tasks/:id` | 请求体可为空对象，返回 `204`。删除父任务时一并删除其交接的执行子运行，并把仍在 `running` 或 `waiting` 的运行置为 `cancelled`；运行记录保留。作为未删除的交接子运行单独删除返回 `409`，未知运行返回 `404`。删除后 `GET /runs/:id`、`/graph`、`/questions` 返回 `404`，任务列表与会话隐藏；日志接口仍可按运行 ID 读取。 |
| `GET /runs/:id` | `200`，返回 `runId,workspaceId,kind,status,phase,round,revision,graphVersion`，以及已有的 `specRef,handoff,mergedCommit,review,error`。以自定义分析图启动的需求分析另带 `currentAnalysisFlow: true`。可续跑的执行另有 `canResume: true`；需要确认模型重发时另有 `resumeRequiresConfirmation: true`，见[后端设计 §3.1](backend-design.md#31-存储与恢复)。需求分析另有 `conversation`，其中 `discussion[].order`、`questions[].order` 与 `answerOrder` 使用同一 SQLite 插入顺序，不是时间戳。未知或已删除运行返回 `404`。 |
| `GET /runs/:id/spec` | `200 {markdown}`，仅返回未删除且处于 `published` 阶段的需求运行所引用的正式规格。工作区和版本由运行确定，不接收文件路径。交接后优先读取同工作区、同版本的执行输入快照；无快照时读取工作区原文件。两种来源均校验发布摘要。未知、已删除、未发布、非需求运行或规格不存在时返回 `404`，交接引用或正文摘要与登记版本不符时返回 `409`。 |
| `GET /runs/:id/graph` | `200`，返回 `graphVersion,revision,maxRoundsPerTopic,nodes,edges,agents,instances`，有记录时附 `positions` 与按轮次划分的任务 `rounds`。节点含 `id,kind,agentId?,label?,detail?,state`，边含 `from,to,outcome?`，角色含 `id,role,prompt,task`。`instances` 区分同一模板在不同轮次的调用：普通 Agent 实例含 `id,runId,agentId,role,prompt,task`，执行任务与交付实例含 `path`，交付实例不带 `runId` 与 `prompt`；不返回私有消息。未知或已删除运行返回 `404`。 |
| `GET /runs/:id/logs?after=…` | 按递增日志 ID 返回 `{entries,more,status}`。省略 `after` 从头读取；游标须为非负安全整数的十进制字符串，否则返回 `400`。每页最多 100 条，使用最后一条 `id` 作为下一次 `after`；无新记录时 `entries` 为空、`more:false`。未知运行返回 `404`。 |

执行运行的图响应另外包含 `taskResults[轮次][任务 ID]`，每项只含 `commit`（完整 Git 哈希）、`summary`（执行摘要）和 `checks`（按回复顺序的任务验收条件）。服务端从同次任务调用的已校验回复和已保存的任务提交组装结果，不返回该回复的原文、提示词或工具记录。历史轮也使用这些检查点；缺少任一有效记录时省略该任务，不用整轮合入提交补齐。没有可用结果时返回空对象。`checks` 不表示独立审查已通过，结果更新也不要求运行 `revision` 变化。

执行图还返回按轮次索引的 `mergeResults` 和 `reviewResults`。汇总项只含 `commit` 和 `summary`，同轮已校验的摘要与确认合入的提交缺一不可。审查项含 `reviewedCommit`、`verdict`、按原顺序的 `items`、`issues`、`suggestions` 和可选 `noTestsReason`；`items` 含 `check`、`passed` 和证据说明 `evidence`，不含工具记录。服务端完成验收和测试判定后才按轮保存正式审查结果；换轮不覆盖旧轮，不从旧模型回复推断缺失结论。两个映射缺少该轮结果时省略该轮，均无结果时各返回空对象。

## 5. 问答、审批与运行控制

| 请求 | 成功响应与约束 |
| --- | --- |
| `GET /runs/:id/questions` | `200`，返回未答问题数组；运行不处于 `running` 或 `waiting` 时返回 `[]`，未知或已删除运行返回 `404`。条目以 `id,runId,kind,question` 标识，选择题可含 `items,draft`，运行控制问题可含 `purpose`；审批为 `tool_approval`，含相应的 Agent、调用、命令与目录或 URL 与目标路径等上下文。 |
| `POST /runs/:id/questions/:qid/draft` | 请求 `{index,answers}`，返回 `204`。仅适用未关闭的多项业务问题；`index` 从零起算且须在题目范围内，`answers` 与问题数等长，当前位置之前必须已有有效答案，未答项为 `null`。无效草稿返回 `422`，问题未知、已关闭或运行不活跃返回 `409`。 |
| `POST /runs/:id/questions/:qid/answer` | 请求 `{answer}`，返回 `204`。普通业务问题用文本，多项问题用完整答案数组，审批用 `{allow:true}` 或 `{allow:false}`。未知问题返回 `404`；重复答复、问题已关闭或运行不活跃返回 `409`；无效答案返回 `422`。首次空提交问题（ID 以 `/git-baseline/empty-commit` 结尾）的文本只接受 `同意` 或 `拒绝`。 |
| `POST /runs/:id/resume` | 请求 `{}`，返回 `204`。可续跑已取消的需求分析会话，或带 `canResume: true` 的执行运行；有 `resumeRequiresConfirmation: true` 时，调用者须先向用户告知重复计费风险并取得确认。请求本身即为续跑指令，不符合续跑条件或运行修订已改变时返回 `409`；未知或已删除运行返回 `404`。恢复规则见[后端设计 §3.1](backend-design.md#31-存储与恢复)。 |
| `POST /runs/:id/handoff` | 对已发布规格发起手动交接或重试，传 `{}` 使用默认工作流，传 `{graphVersion,graphRevision}` 使用选定版本；两个版本字段必须同时提供，只给一个返回 `422`。返回 `200 {status:"started",runId}` 或 `200 {status:"failed",error}`，没有可交接规格返回 `409`；选定版本不存在或子运行启动失败时以 `200 failed` 返回。重复交接返回同一个执行运行。 |
| `POST /runs/:id/cancel` | 请求 `{}`，返回 `204`；未知运行返回 `404`。取消语义见[后端设计 §3.1](backend-design.md#31-存储与恢复)。 |

需求澄清和执行中允许 `ask_user` 的 Agent 共用该工具。分析调用要求 `{question,items:[{question,options:["选项 A","选项 B"]}]}`：外层 `question` 是批次标题，`items` 按显示顺序提供 1–24 道题，每题有 2–12 个不同的非空选项；不要求选项的调用仍可只传 `question` 作为自由文本问题。工具等待整批答案后继续。

每项答案为 `{option:0}`（从零起算）或 `{custom:"其他方案"}`；正式提交不允许遗漏、越界或不合法的自定义项，草稿中的自定义项可为空。`purpose: analysis-revision` 的问题同样接受自定义文本，并作为下一轮修订要求。Shell 审批可显示 `agentId,taskId,callId,command,cwd,reason,requestedScope`，下载审批显示 `url,path` 等字段；权限边界见[后端设计 §3.2](backend-design.md#32-工作区与工具权限)。

## 6. TypeScript 宿主 API

本节的 `id` 是宿主调用 ID，不是 HTTP 业务 `runId`。公开类型以[宿主模块入口](../../src/server/workflow/index.ts)为准。以下示例在调用方提供 `runStore` 与模型配置的上下文中使用；测试可注入替代的 `RunStore` 和模型函数。

### 6.1 组图与推进

`Graph.entry` 选择入口。节点用 `accept` 校验输入；Agent 的 `read` 解析并校验最终文本。节点返回具名 `outcome` 选择 `routes`；`next.target.input` 只传映射后的 JSON，不继承上游对话。`end` 结束宿主运行，不发布业务产物。

```ts
import {createDeepSeekClient, WorkflowHost, type Graph} from '../../src/server/workflow/index.ts';

const flow: Graph = {
  version: 'clarify-v1', entry: 'clarify',
  nodes: {
    clarify: {
      kind: 'agent', tools: ['ask_user'],
      prompt: '缺少必要信息时调用 ask_user。最终返回 JSON：{"brief":"…"}。',
      accept: input => typeof input === 'string' && input.trim().length > 0,
      read(text) {
        const value = JSON.parse(text);
        if (typeof value?.brief !== 'string' || !value.brief.trim()) throw new Error('无效简报');
        return {outcome: 'ready', brief: value.brief};
      },
      routes: {ready: {kind: 'next', target: {to: 'summary', input: ({brief}) => brief}}},
    },
    summary: {
      kind: 'control', accept: input => typeof input === 'string',
      run: brief => ({outcome: 'done', brief}),
      routes: {done: {kind: 'end'}},
    },
  },
};

const model = createDeepSeekClient({endpoint, apiKey, model: modelName});
const host = new WorkflowHost(runStore, model);
const {id} = await host.start(flow, '整理活动需求');
const state = await host.advance(id);
```

`start(graph,input,id?)` 保存初始记录，可由调用方提供唯一 ID；`advance` 才调度并返回等待态或终态。同一运行的并发 `advance` 共用一次推进。启动时复制节点、工具清单与连线；校验、映射和控制回调须是确定性的纯函数。改变图或回调语义时使用新版本，并为已有运行保留原定义。

### 6.2 回答、恢复与取消

`questions(id)` 返回活动运行中已提交且未回答的业务问题，不包含外部工具请求；其他分支仍在推进时也可查询。`answer` 只保存答案，不发起模型调用；同一问题只接受第一个成功提交的答案。工具批次的答案可乱序提交，全部落盘后原节点才可续接。`wait` 节点也使用该接口，以 `question` 定义问题，由 `read` 根据原输入和答案产生结果。

```ts
const [item] = host.questions(id);
if (item) {
  await host.answer(id, item.id, '周六下午');
  await host.advance(id);
}

// 进程重启后，旧宿主不再推进该调用。
const recovered = new WorkflowHost(runStore, model);
const snapshot = await recovered.restore(flow, id);
if (snapshot.status === 'running') await recovered.advance(id);
// waiting 状态继续使用 recovered.questions / answer / advance。
```

`cancel(id)` 提交取消后发出中止信号，迟到的模型结果和答案不能再推进。恢复使用原版本图和同一存储；模型结果不明时遵循[后端设计 §3.1](backend-design.md#31-存储与恢复)。

### 6.3 并行与动态 Agent

`fork.branches` 为每路提供连线和输入映射。分支用 `arrive` 汇合，不能直接 `end`；未到达的分支不阻挡其他分支执行。所有分支到达后，`join.input` 按派发顺序接收结果并计算后继输入。`dispatch.select` 返回 `{id,input}` 列表，只派发本轮存在且未删除的执行 Agent，使用相同的汇合规则。

`manage_agent(create)` 接受 `{action:'create',template,prompt,tools,scope}`。`template` 指向 `Graph.dynamic` 中的输入、结果与路由契约；`tools` 必须显式提供且是创建者权限的子集。`scope:'execution'` 实例须经 `dispatch` 才执行，`scope:'artifact'` 实例仅供调用方读取 `RunSnapshot.agents` 并组装产物。`manage_agent(delete)` 接受 `{action:'delete',id}`，只允许删除调用节点在本轮创建且无活动调用或汇合引用的实例。宿主保留历史，对同一节点调用重复提交相同工具请求时复用原结果。

### 6.4 快照、模型与外部工具

`RunStore.save(snapshot)` 原子提交整份快照，初始 `revision` 为 `0`，后续递增；成功才返回，拒绝表示未提交，适配器须先核对不确定的写入结果。`load(id)` 返回最近一次完整快照。保存失败时，`advance` 拒绝且不启动依赖未提交结果的后继；同一宿主可再次 `advance`，不重发已经取得结果的模型请求。每个调用只由一个宿主推进。快照可含提示词、模型上下文和用户答案，调用方负责授权、保护快照和发布正式产物，不直接将快照作为前端响应。

`createDeepSeekClient` 的 `onText` 是可选的累积文本预览，不是已提交结果。最终 `Completion` 返回回复或完整工具批次；错误类别见 [DeepSeek API 接入参考 §3](deepseek-api.md#3-流式响应)。宿主取得完整工具批次后才校验节点工具白名单与解析参数，不在解析流时执行工具。内建工具由宿主校验；外部工具的业务参数及权限由调用方的受信适配器校验。

文件工具、原生 Shell 和依赖下载由上层执行，宿主只记录请求。记录提交后，适配器经 `externalRequests(id)` 取得工具名和参数，校验后用 `answer` 回填实际结果。此接口与面向人的 `questions(id)` 分离；本服务的授权规则见[后端设计 §3.2](backend-design.md#32-工作区与工具权限)。
