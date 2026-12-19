# Agent Note: 以主持式讨论承载可配置群聊

Status: implemented

## Problem

主持式讨论已有主持人、成员、议题、轮次和末轮用户裁决，但它的形态固定：议题只能由主持人在运行时创建，发言只能逐一点名，末轮未收敛一律交给用户裁决。产品需要一种独立的群聊形态，允许预先配置议题、配置发言规则、配置末轮是否请求用户裁决，并以公开记录和结论两项输出交付。另写一套群聊调度会复制主持、成员、恢复和公开发言的逻辑；直接改变主持式讨论的默认规则又会破坏需求分析复用的讨论流程。

## Decision

[群聊模块](../../../../packages/workflow-modules/src/group-chat/index.ts)是复用 `discuss` 的内置特殊模块，不另起调度器。共享讨论逻辑只增加可选的会话字段：`agenda` 预置议题、`speechRule: 'host' | 'round'`、`arbitration` 末轮裁决开关和 `hostPrompt` 主持人补充提示；这些字段缺省时保持主持式讨论与需求分析的原有行为。

- 预置议题在主持人首次进入前按顺序创建为 `T1…Tn` 并写入讨论状态；议题上限读取 `maxTopics ?? topics`。`agenda` 只创建一次，恢复时不会重复添加。
- `host` 规则只向主持人提供 `select_speaker`，每次正式发言使轮次加一。`round` 规则只提供 `run_round`：按开始时已有成员顺序逐个调用，整轮完成后轮次加一；成员返回空白时整轮失败，不发布发言也不计轮。
- 每名成员发言后保存进度检查点，调用键为 `speaker-<run_round 调用键>-<成员 ID>`，恢复时沿用已完成的成员调用，不重复计轮。整轮完成后统一写入公开发言和 `discussion.speech`。
- `finish_topic` 在 `t.round >= max.rounds` 且未收敛时，`arbitration` 为真走既有用户裁决交互；为假直接采用主持人提交的 `conclusion`，不产生交互或用户决定。`arbitration` 缺省为真。
- 主持人接收的规则说明由模块配置生成并追加到系统提示，因此沿用现有 `facilitator` 等主持模板，不要求专门的群聊角色。
- 模块输出 `record`（公开议题、发言、用户决定）与 `conclusion`（汇总、逐题结论、用户决定）。`decisions` 在两处保持一致，`answerRef` 指向交互 ID。
- 工程模板 `group-chat` 与工作流 `group-chat` 预置 `analyst`、`designer`、`facilitator`，默认按议题和 `host` 规则运行。

## Alternatives considered

- 另写独立群聊调度模块：可以完全自定义轮次与输出，但会重复主持人、成员、公开记录、裁决与恢复逻辑，并且产生两套等待语义；选择复用 `discuss` 并扩展选项。
- 直接把默认讨论改成整轮发言或去掉末轮裁决：实现更集中，却会改变需求分析与审查的既有契约和恢复行为；改为可选会话字段，默认值不变。
- `round` 规则下每名成员发言后立即计轮并逐条发布：轮次会退化成发言条数上限，与轮流规则冲突；改为整轮计轮、整轮结束统一发布。代价是轮内只有 `stream.delta` 的实时片段，正式发言在整轮结束才出现。

## Consequences

[需求直达设计](../architecture/2026-12-20-discussion-text.md)更新文本图中的群聊端口与主持人交付。

主持式讨论、需求分析和独立审查的既有测试保持不变。群聊的轮次语义取决于发言规则：`host` 规则一次发言计一轮，`round` 规则一整轮计一轮；`round` 规则在整轮进行中不写公开发言，前端只能先用流式片段预览。画布属性面板把 `agenda` 与 `speechRule` 作为通用 JSON 字段渲染，尚无专用列表或下拉控件。群聊的主持提示依赖模块配置覆盖，模板中的主持人系统提示若与规则冲突，以本次追加的规则说明为准。

## Testing

[群聊集成测试](../../../../tests/integration/group-chat.test.ts)覆盖预置议题、`host` 规则末轮用户裁决后回答问题并交付、`arbitration: false` 时直接总结、`round` 规则顺序发言与重启恢复不重复计轮，以及群聊工程模板与非法配置拒绝；既有[公开发言](../../../../tests/integration/public-speech.test.ts)、[需求分析](../../../../tests/integration/requirements.test.ts)、[执行](../../../../tests/integration/execution.test.ts)与[文档](../../../../tests/integration/documents.test.ts)测试继续覆盖共享讨论逻辑的默认行为。
