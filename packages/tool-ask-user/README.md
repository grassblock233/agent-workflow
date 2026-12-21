---
description: "将业务问题转换为可恢复的用户交互并校验正式答案。"
kind: "package-reference"
---

# @weave/tool-ask-user

## 概述

`askUser()` 创建独占工具 `ask_user`，把一组业务问题转换为 `kind: business` 的交互等待。工具只负责提问，[工具执行器](../tool/README.md)定义回答与消费规则，[Core](../core/README.md)保存交互并唤醒原调用。业务回答不授予文件或命令权限。

## 目录

- [用户提问](#用户提问)
- [校验与恢复](#校验与恢复)
- [同一响应中的其他调用](#同一响应中的其他调用)
- [开发与验证](#开发与验证)

## 用户提问

`askUser(maxQuestions = 5, maxOptions = 6)` 返回一个工具对象。一次调用必须提供至少一道题。默认至多 5 题，每道选择题至多 6 个预设选项。工厂参数同时决定工具说明、模型可见 Schema 和运行时校验范围。题数超限时返回分批提问建议，选项超限时指出题号与上限。两者均不创建待办。

```json
{
  "questions": [
    { "type": "text", "question": "笔记主要在哪些场景使用？", "required": false },
    {
      "type": "single_select",
      "question": "标题为空时怎么办？",
      "options": [{ "label": "拒绝保存", "recommended": true }, { "label": "使用默认标题" }],
      "allow_custom": true
    },
    {
      "type": "multi_select",
      "question": "在哪些位置提示用户？",
      "options": [{ "label": "编辑器" }, { "label": "列表" }]
    }
  ]
}
```

| 题型 | 输入规则 | 正式答案 |
| --- | --- | --- |
| `text` | 不提供预设选项，不开启自定义选项 | `text` 填写正文 |
| `single_select` | 至少一项，最多推荐一项 | 选择一个选项 ID，或在允许时填写自定义文本 |
| `multi_select` | 至少一项，可推荐多项 | 可选择多个不同的选项 ID，可按配置附加自定义文本 |

题干和选项标签均须包含非空白文字。推荐项只作提示。自定义文本不占预设项名额，因此 6 个选项再加自定义入口有效。单选题不能同时选预设项和填写自定义答案。仅 `required: false` 的题目可以留空或单独提交 `{ "skip": true }`。

一次合并相互独立的问题。若只有用户选择云端部署后才需要询问部署区域，先提交部署方式，收到结论后另行提问。单组问题没有按答案跳题的机制。

## 校验与恢复

下面的独立示例用内存保存一次单选题。模型只提供问题和标签，交互、题目和选项 ID 均由程序生成。

```ts
import { Registry, batch, dispatch, interaction, submit, consume, ok } from '@weave/tool';
import { askUser } from '@weave/tool-ask-user';

const tools = new Registry([askUser()]);
const request = batch(tools, [{
  id: 'question-1',
  name: 'ask_user',
  arguments: {
    questions: [{
      type: 'single_select',
      question: '空标题如何处理？',
      options: [{ label: '拒绝保存' }, { label: '使用默认标题' }],
    }],
  },
}]);
await dispatch(request, tools);
const result = request.entries[0].result;
if (result?.status === 'waiting' && result.wait.kind === 'interaction') {
  const item = interaction('question-1', result.wait.prompt, result.wait.id);
  const q = item.questions[0];
  const answer = { [q.id]: { selected: [q.options[0].id] } };
  submit(item, item.revision, answer, true); // 保存草稿，仍为 Pending
  submit(item, item.revision, answer);       // 正式提交，进入 Answered
  await dispatch(request, tools, {
    settle(wait) {
      if (wait.id !== item.id || item.status !== 'Answered') return;
      const [labels] = consume(item);
      return ok(item.answer, q.question + ' ' + labels.join('、'));
    },
  });
}
```

`submit` 按问题 ID 接收回答。未知问题、额外字段、重复或越界的选项均无法通过校验。草稿允许必答题暂时留空。正式提交会清除草稿，迟到的草稿或第二个窗口的过期回答得到 `INTERACTION_CONFLICT`。

宿主保存原批次和等待 ID。恢复时由 `settle` 返回正式结果，避免再次创建问题。结构化答案保留在 `data`，工作台宿主将题干和选项文字写入模型可见内容，并标注跳过的题目。工具没有缩减展示器，正式答案在整次响应的字符预算中按全文保留。

## 同一响应中的其他调用

```mermaid
sequenceDiagram
    participant A as Agent
    participant T as 工具执行器
    participant U as 用户交互
    A->>T: 读 A、提问 B、写 C
    T->>T: 保留 A 的结果
    T->>U: 登记 B 与恢复位置
    U->>U: 保存草稿，等待正式提交
    U-->>T: B 的正式回答
    T->>T: 按原参数校验 C，必要时另行审批
    T-->>A: 按原调用 ID 回填 A、B、C
```

回答 B 不会改变 C 的参数。如果写入内容取决于回答，应将写入留到下一次模型响应。若 C 后还有一次提问，则整组结果在第二次正式回答后才可能收齐，之前完成的写入不重放。

独立提问节点等待时，依赖其输出的分支不能继续，其他分支仍可推进。若所有分支都需要该决定，把提问放在分叉之前。业务等待不保持模型连接，也不主动清理所属 Agent 的[后台命令](../tool-shell/README.md)。

## 开发与验证

[工厂入口](src/index.ts) 定义参数和业务提示。[独立测试](tests/ask-user.test.ts) 检查通过注册表派发后产生的等待。边界检查可分别构造 5 题与 6 题、6 项与 7 项、单选多推荐和空必答题，核对超限返回错误且原调用不会被静默改写。

在仓库根目录执行 `node --import tsx --test packages/tool-ask-user/tests/ask-user.test.ts packages/tool/tests/executor.test.ts`。
