# 群聊

`group-chat` 模块把[主持式讨论](multi-agent-debate.md)封装成一次群聊：接收讨论目标与可选材料，按预置议题或主持人制定的议程逐题发言，交付公开记录和汇总结论。模块不发布规格文档，也不创建 Git 工作树；需要需求审查或执行交付时使用对应模块。实现见 [group-chat 入口](../src/group-chat/index.ts)，模板见[群聊工作流](../../../templates/workflows/group-chat/workflow.json)。

## 1. 输入、输出与配置

输入为必填的 `goal: String` 和可选的 `material: JSON`，两者作为讨论材料交给主持人和参与者。输出为 `record: JSON` 和 `conclusion: JSON`，结构见 §4。

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `host` | `facilitator` | 主持人角色模板，负责建立成员、组织发言和汇总 |
| `participants` | `[]` | 允许 `create_participant` 用 `template` 邀请的角色模板；传 `role` 创建临时角色不受此表限制 |
| `members` | `8` | 成员数量上限 |
| `maxTopics` | `20` | 议题数量上限 |
| `agenda` | `[]` | 预置议题标题列表 |
| `speechRule` | `host` | 发言规则：`host` 由主持人逐一点名，`round` 每轮由当前全部成员依次发言 |
| `rounds` | `12` | 每题轮次上限 |
| `arbitration` | `true` | 达到轮次上限且未收敛时是否请求用户裁决 |

表单字段由模块校验：`rounds`、`members` 和 `maxTopics` 必须是正整数，否则报 `INVALID_LIMIT`；`agenda` 的每一项必须是非空字符串且数量不超过 `maxTopics`，否则报 `INVALID_AGENDA` 或 `AGENDA_LIMIT`；`speechRule` 只能是 `host` 或 `round`，否则报 `INVALID_SPEECH_RULE`；`arbitration` 必须是布尔值，否则报 `INVALID_ARBITRATION`；`host` 和 `participants` 引用的角色模板必须存在。模块使用严格表单，未声明的配置字段报 `INVALID_MODULE_FIELD`。

群聊沿用[主持式讨论](multi-agent-debate.md)的受约束角色规则：主持人与成员不继承角色模板上的 `skills` 与 `mcp` 绑定，成员只收到材料的紧凑索引/摘要；需要技能或 MCP 工具的角色应使用画布上的普通 Agent 节点。

## 2. 预置议题与发言规则

`agenda` 非空时，模块在主持人首次进入前按顺序建立 `T1`、`T2`……议题并记录 `discussion.topic`，主持人直接从第一项未结束的议题推进，不必再次创建；仍可在 `maxTopics` 内用 `create_topic` 补充议题。`agenda` 为空时由主持人自行创建议题。

`speechRule` 决定主持人可用的发言工具。`host` 规则提供 `select_speaker`，每次点名一位成员发言，一次正式发言计一轮。`round` 规则提供 `run_round`，一次让 `run_round` 开始时已有的全体成员按编号顺序各发言一次，整轮完成后计一轮，轮内成员的发言在整轮结束时统一登记为公开发言；该规则下不提供 `select_speaker`。两种规则下只有非空的正式发言计轮：`host` 规则下空白发言不发布、不计轮；`round` 规则下任一成员空白会使整轮失败，本轮不发布、不计轮；失败都以 `MISSING_REQUIRED_OUTPUT` 回填主持人。

同一轮内后发言的成员能获得本轮先发言成员的内容，成员也会按游标收到此前未收到的公开发言。暂停或恢复时，已完成的成员发言按稳定调用键复用，不重复调用，也不重复计轮。完整的共享规则见[主持式讨论](multi-agent-debate.md)。

## 3. 末轮裁决与结论

每题到达 `rounds` 上限仍未收敛时，主持人在 `finish_topic` 中传 `converged=false`：

- `arbitration=true`：模块以 `arbitration` 交互请求用户裁决，可提供 2 至 6 个选项并允许自填，或请求文本回答，只消费该请求的正式回答。主持人收到裁决后再次调用 `finish_topic` 总结本题，议题结论以“用户裁决”开头并附主持人总结，用户决定同时写入 `decisions`。
- `arbitration=false`：模块直接采用主持人提交的 `conclusion` 作为本题结论，不产生用户交互，也不新增用户决定。

未到上限且未收敛时，`finish_topic` 返回 `CONTINUE_DISCUSSION`。全部议题关闭后，主持人用 `finish_discussion({ summary })` 提交汇总。`arbitration` 只改变末轮未收敛的处理方式，提前收敛仍直接完成。共享的议题、裁决和恢复规则见[主持式讨论](multi-agent-debate.md)。

## 4. 公开记录与交付结论

`record` 保存公开内容：

```json
{
  "topics": [{ "id": "T1", "title": "标题保存", "round": 1, "conclusion": "……" }],
  "speeches": [{ "topic": "T1", "member": "P1", "role": "产品", "round": 1, "text": "……", "time": "……" }],
  "decisions": [{ "id": "D-……", "answerRef": "……", "text": "……" }]
}
```

`conclusion` 面向交付：

```json
{
  "summary": "主持人汇总",
  "topics": [{ "id": "T1", "title": "标题保存", "conclusion": "……" }],
  "decisions": [{ "id": "D-……", "answerRef": "……", "text": "……" }]
}
```

`topics` 按议题顺序列出编号、标题、已用轮次和最终结论；`speeches` 按公开发言顺序列出议题、成员编号、角色名、轮次、正文和时间。`host` 规则下每名成员每次发言的 `round` 递增；`round` 规则下同一轮的全部成员共享同一个 `round`。`decisions` 在 `record` 与 `conclusion` 中内容一致，`answerRef` 指向产生该决定的交互；`summary` 只出现在 `conclusion` 中。

## 5. 模板

[群聊工作流](../../../templates/workflows/group-chat/workflow.json)从入口接收 `goal` 和可选的 `material`，交给 `group-chat` 模块，并把 `record`、`conclusion` 连接到出口。默认配置为主持人 `facilitator`、可邀请 `analyst` 与 `designer`、`speechRule=host`、`arbitration=true`、每题最多 12 轮。

[群聊工程模板](../../../templates/projects/group-chat.json)的标识为 `group-chat`，前提为 `["model","credential"]`，复用 `facilitator`、`analyst`、`designer` 三个角色模板，默认工作流为 `group-chat`。

## 6. 验收场景

预置议题直接成为可讨论的议题，数量受 `maxTopics` 限制。`host` 规则逐次点名并逐次计轮；`round` 规则一次让全部成员依次发言，整轮结束才计一轮，中途重启不重复发言或计轮。轮次上限前收敛不请求裁决；达到上限仍未收敛时，开启 `arbitration` 只产生一次裁决请求并把回答写入结论，关闭 `arbitration` 则直接接受主持人的结论。交付结果同时包含 `record` 与 `conclusion`，字段与 §4 一致。非法上限、空议题、非法发言规则或裁决类型、未知模板和未声明配置字段在校验阶段被拒绝。

参见[群聊实现](../src/group-chat/index.ts)、[群聊测试](../../../tests/integration/group-chat.test.ts)和[主持式讨论](multi-agent-debate.md)。
