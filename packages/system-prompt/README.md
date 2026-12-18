# @weave/system-prompt

本包负责按顺序渲染系统消息及其段落。正式调用与能力绑定见[角色与输入](../../docs/backend/agent-prompt-sources.md)，工具指导的注册见[工具包](../tool/README.md#注入工具)。

`assemblePrompt` 接收角色原文、可见工具名集合、宿主指导对象和交付文本。基础段排序值为 100，角色段为 200，工具指导使用 300–799，交付段为 900。同序段按 ID 排序。渲染跳过空段，保留非空段原文，以两个换行拼接。共享指导使用同一个对象，同 ID 的不同定义报 `GUIDANCE_CONFLICT`。

包测试固定输入与顺序。变更文案时，在[组装测试](tests/assemble.test.ts)与[真实请求测试](../agent-node/tests/prompt.test.ts)核对正文、段标识与工具集合是否一致。
