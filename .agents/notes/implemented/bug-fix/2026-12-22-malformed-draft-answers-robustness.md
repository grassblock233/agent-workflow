# Agent Note: 让答案处理函数容忍畸形草稿输入

Status: implemented

## Problem

`questionQueue.ts` 的 `choiceCount`、`validateQuestion`、`cleanAnswers` 直接调用 `choice.text?.trim()` 和 `(choice.selected ?? []).filter(...)`。这些函数的输入来自 `loadLocalDraft()`（sessionStorage 经 JSON.parse，只校验是对象、不校验字段类型）和服务端草稿。当本地草稿被旧版本写入、跨版本迁移或手动篡改而含错误类型的字段时（如 `text: 123`、`selected: 'notarray'`），`?.trim()`/`filter` 会抛 `TypeError`。

`cleanAnswers` 位于问答框渲染与草稿保存的关键路径（`QuestionCard.tsx` 的 unmount flush 与每次保存），一旦畸形草稿进入会导致问答框崩溃、用户无法答复或关闭。模糊测试确认：3 种题型 × 2 类畸形字段 × 4 个函数共 36 处崩溃。

## Decision

新增 `safeChoice(choice)` 把任意输入强制规范化为 `{ selected: string[], text: string, skip: boolean }`：
- 非对象 → 全空；
- `selected` 仅保留非数组之外的、类型为 string 的项（非数组按空数组）；
- `text` 仅当是 string 时保留，否则空串；
- `skip` 仅 `=== true` 为真。

`choiceCount` 与 `cleanAnswers` 全部改用 `safeChoice`，彻底不抛异常。`validateQuestion` 用 `safeChoice` 取规范化值参与校验，同时对原始字段保留了「非法类型给出友好错误」的分支（`selected` 非数组、`text` 非字符串时返回 error 而非崩溃），既不丢失对真实用户输入的校验，也不会因畸形草稿崩溃。

## Alternatives considered

- 在 `loadLocalDraft` 入口做严格校验：能挡住 sessionStorage 来源，但服务端草稿与其它 `cleanAnswers` 调用点仍可能带畸形值；在消费端统一规范化更彻底。
- 全局 try/catch 包住渲染：能避免白屏但掩盖问题，且保存路径仍会失败；不如在数据层规范化。
- 直接丢弃整份畸形草稿：会丢失用户其它题目的正常填写内容；逐字段清洗更友好。

## Consequences

- **收益**：问答框对畸形/旧版本草稿具备韧性，不再因 wrong-type 字段崩溃；`cleanAnswers` 输出的始终是合法 `Answer`。
- **行为变化**：畸形 `selected`（非数组）在 `validateQuestion` 中由「崩溃」变为「返回错误提示」，在 `cleanAnswers` 中按未填清洗；真实用户的合法输入行为完全不变。
- **代价**：每次调用多一次字段规范化，答案规模很小，可忽略。

## Verification

`packages/client/tests/questionQueue.test.ts` 新增「畸形草稿答案不使答案处理函数崩溃，非法值按未填处理」，覆盖 3 种题型的 `text:123` 与 `selected:'notarray'`，断言 `choiceCount`/`validateQuestion`/`firstMissingQuestion`/`answerComplete`/`cleanAnswers` 均不抛异常且 `cleanAnswers` 输出 `{}`；修复前该测试失败，修复后通过。完整 `npm test` 736 通过 / 7 失败（7 项为沙箱 root 权限断言，与本改动无关），`npm run check` 通过。
