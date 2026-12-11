# Agent 提示词来源

本文是后端维护参考，说明需求分析和任务执行中的 Agent 提示词定义在哪里、运行时如何选取和组装，以及应修改哪一处。本文不复制完整提示词，也不定义工作流或授权规则；业务流程见[项目核心工作流](../core-workflows.md)，运行与权限契约见[后端设计](backend-design.md)。

## 1. 内置预设与覆盖范围

[`src/server/runs/agent-prompts.ts`](../../src/server/runs/agent-prompts.ts) 是内置预设的集中维护入口。修改源码后需要重启或重新部署服务；其中只有图级默认值随新建内置图写入，阶段和宿主指令则在模型调用时组装。

| 导出 | 内容 |
|---|---|
| `presetRoles`、`presetPrompts` | [内置图](../../src/server/runs/diagram.ts)使用的角色名和角色提示词；节点职责 `task` 是图配置的一部分。 |
| `analysisPrompts` | 澄清、拟定议程、点名、顾问发言、判断分歧、记录裁决、起草规格和审查裁决。 |
| `executionPrompts` | 生成执行图、运行内编排、执行任务、处理冲突、集成摘要和独立代码审查。 |
| `hostPrompts` | 消息拼接、文本／JSON 输出和精简规则、工具使用说明、格式重试及字段修复指令。 |

选择已保存图版本时，使用该版本自己的 `role`、`prompt` 和 `task`，不会用当前的内置角色预设覆盖。对于已落盘的版本，[节点加载器](../../src/server/infrastructure/node-files.ts)从 `.weave/graphs/<版本>/nodes/<节点>.md` 的 JSON 头部读取 `role` 和 `prompt`，从正文读取 `task`。`planner` 不写入节点 Markdown，仍从保存的数据库图记录读取；未落盘的版本也直接使用图记录。

`.weave/runs/<运行>/<步骤>.md` 记录运行实例，不是提示词配置入口。动态图角色的具体文案来自上游模型输出；预设文件管理的是生成这些角色时使用的指令，不包含每个动态角色的完整文案。

## 2. 各角色实际使用的提示词

需求分析和任务执行中，角色与当前阶段的配对由[业务编排](../../src/server/runs/workflows.ts)决定。同一角色可在不同步骤使用不同的阶段契约。

| 工作流 | 角色或节点 | 角色配置与阶段契约 |
|---|---|---|
| 需求分析 | `host`（需求主持人） | 角色配置来自分析图；负责澄清、设计议程、点名、判断分歧、记录用户裁决和起草规格。 |
| 需求分析 | `review_host`（规格审查主持人） | 角色配置来自分析图；负责审查议程和讨论，记录相关裁决，并对规格草案给出审查结论。 |
| 需求分析 | 设计顾问、审查顾问 | 优先使用所属讨论组在图中配置的顾问；没有预设时，由相应主持人的议程输出生成角色、提示词和职责。发言时追加 `analysisPrompts.speech`。 |
| 任务执行 | `planner`（任务编排器） | 角色配置来自执行图，调用时使用 `executionPrompts.plan`。首轮已有预生成验收条件时不调用；仅有预设执行角色时，只补整体检查项，不重派任务。返工轮根据审查反馈重新编排。 |
| 任务执行 | `executor`（执行 Agent） | 首轮使用图中已有的执行角色，或由 `planner` 生成；返工轮使用 `planner` 本轮生成的任务定义。执行时追加 `executionPrompts.execute`。 |
| 任务执行 | `merge`（代码汇总者） | 角色配置来自执行图；解决冲突用 `executionPrompts.resolve`，生成集成摘要用 `executionPrompts.summary`。 |
| 任务执行 | `review`（独立代码审查者） | 角色配置来自执行图；使用 `executionPrompts.inspection` 核对实际代码、验收条件和测试证据。 |
| 两条工作流 | `publish`、`deliver` | 分别是规格发布和执行交付的控制节点，不调用模型；显示用的节点描述不是 Agent 提示词。 |

生成执行图与运行内编排是两次不同的调用。[`WorkspaceCatalog.generate`](../../src/server/application/workspace-catalog.ts) 直接将 `executionPrompts.generateGraph` 作为 `system` 消息，将正式规格放入 `user` 消息，不提供工具。生成结果中的 `checks` 和首轮执行角色随执行图版本保存；这一步不调用运行内的 `planner` 节点。

`generateGraph` 与 `plan` 共用任务拆分、依赖与角色交接指令。只要需要新派任务，两条入口都按[任务编排与执行](../core-workflows.md#3-任务编排与执行从规格到经审查的文件)的规则生成 `task` 和 `prompt`，不改写图中已有的执行角色配置。

## 3. 发送给模型的消息

[常规 Agent 调用](../../src/server/application/run-service.ts)按 `role → prompt → 职责（task）→ 当前阶段契约` 拼成 `system` 正文，再根据阶段和可用工具附加精简、Shell 环境或澄清问答说明。顾问发言、用户裁决后的讨论小结及执行集成说明直接返回文本正文，不追加通用短句指令，由宿主在 `system` 开头注入文本规则。运行内编排也不追加通用短句指令。其余结构化步骤的公共 JSON 规则在分析调用中位于 `system` 开头，在执行调用中位于末尾。

[工作流宿主](../../src/server/workflow/host.ts)将每步的结构化输入序列化为 `user` 消息，并在工具调用续接时追加工具结果。需求、规格、讨论记录、审查反馈等是当前步骤的输入，不是内置角色提示词。

| 异常 | 提示词如何变化 |
|---|---|
| 结构化步骤的最终输出不是合法 JSON 对象 | [格式重试](../../src/server/runs/json-reply.ts)保留原消息上下文，在 `system` 追加格式修正指令，只接受最终文本，不执行重试返回的工具调用。 |
| JSON 可解析，但字段校验失败且允许修复 | [字段修复](../../src/server/application/run-service.ts)用角色名、当前阶段契约和修复指令重建 `system`，不带原角色 `prompt` 和 `task`；待修复输出、输入、校验错误及相关证据作为 `user` 数据传入，不提供工具。 |

## 4. 修改入口与权限边界

修改新图的默认角色说明，编辑 `presetRoles` 或 `presetPrompts`；修改所有调用某个步骤时共用的要求，编辑对应的 `analysisPrompts` 或 `executionPrompts`；修改某个已保存图中的个别角色，使用图配置和对应的节点文件（`planner` 例外，见 §1）。若要调整动态角色的生成要求，应修改生成它的议程、执行图生成或运行内编排提示词。

提示词不授予工具权限。节点工具白名单由宿主校验，外部工具请求由[工具请求处理器](../../src/server/application/tool-requests.ts)进行权限检查和审批；即使角色提示词要求执行命令，调用仍须满足实际的授权规则。详见[后端设计](backend-design.md) §3.2。
