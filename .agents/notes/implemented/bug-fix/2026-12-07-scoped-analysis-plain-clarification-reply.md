# Agent Note: 接管需求澄清的普通 JSON 提问回复

Status: implemented

## Problem

默认需求分析的澄清步骤可能收到普通 JSON 回复 `{question, items}`，而不是通过 `ask_user` 工具发起的问题。澄清编排随后读取不存在的 `brief`，以“需要非空文本”终止运行。

## Decision

澄清提示明确要求模型通过 `ask_user` 工具提问。若模型未返回有效的 `brief`，但返回了有效的普通 JSON 问题对象，工作流就用现有 `Context.ask()` 将问题显示给用户并持久化答案，再用独立模型步骤生成 `brief`。问题项必须通过与[批量澄清](2026-12-07-analysis-clarification-and-rulings.md)共享的选项校验；不符合此结构的回复仍走字段修复，不猜测或合成用户决定。简报不要求 `scope`，讨论使用统一上限。

## Alternatives considered

- 只加强模型提示不能处理模型继续返回普通问题 JSON 的情况。由工作流兼容这个明确形状，能保留原问题和选项并等待真实用户答复。

## Consequences

该输出漂移不再使运行以空简报失败，用户可以回答原问题并继续需求分析。异常路径增加一次模型调用和一个可恢复的澄清步骤。其他缺少业务字段的模型回复仍属于更广泛的输出契约问题，见[统一模型输出契约提案](../../rejected/bug-fix/2026-12-06-agent-output-reliability-and-concision.md)。

## Verification

`tests/run-service.test.ts` 模拟普通 JSON 提问，验证运行暂停等待答案、保留选项、将用户答案送入后续简报生成，并在不返回 `scope` 时发布规格。
