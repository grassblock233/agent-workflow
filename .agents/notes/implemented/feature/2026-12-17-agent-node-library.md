# Agent Note: 用声明式输入、工具组与命名输出组装单个 Agent

Status: implemented

角色公开字段与画布输入规则由[终结正文](../architecture/2026-12-20-agent-final-text.md)更新。

角色的池接口已由[画布记忆授权边](2026-12-18-frame-memory-pools.md)替换。下文记录角色库初次实现时的决定。

## Problem

旧 `AgentDefinition` 只有名称、提示词、模型、工具和循环策略，Agent 节点端口固定为 `task → text/data`。用户无法在角色库里新建或编辑角色，也无法从工作流给角色传入角色、职责等参数，或要求模型提交文件清单、审查结论等正式成果并区分于最终回复。只把回复文本当作成果会丢失来源与缺项检查。

## Decision

角色定义、节点端口和结束工具共享同一组声明，旧定义保持原有行为。

- `AgentDefinition` 增加 `inputs`、`outputs`、`contexts` 和 `agentManage`。输入/输出字段包含名称、类型、必填、说明和可选默认值/种类；类型限定为 `String`、`Number`、`Boolean`、`JSON`、`File`、`Directory`。输出不能使用保留名 `text`/`data`，输入与上下文名称不能冲突。`validateAgentDefinition` 在 `binding`、工程角色保存、全局发布和导入时统一校验。
- `agentPorts` 按定义推导端口：有非空自定义输入时不再提供默认 `task`，否则输入为 `{task: 'String'}`；上下文接口按访问权追加为 `ContextRead?`/`ContextWrite?`/`ContextReadWrite?`。有自定义输出时输出为 `text` 加各命名输出，否则保留旧的 `{text, data}`。`agentTask` 按输入声明校验必填与类型、应用默认值；有 `task` 时以它为主任务并把其他输入 JSON 附后，否则把输入整体序列化作为任务正文。
- 结束工具 `finish_task` 接受可选 `outputs` 对象。每个键必须已在定义中声明；缺失必填输出返回 `MISSING_REQUIRED_OUTPUT <name>` 而不结束调用，模型可补交缺少项或用相同值重交全部输出。成功的 `finish_task` 仍是该响应唯一工具调用，并以 `output:<name>` 槽位写入提交；`agentOutputs` 把它们映射为命名输出，未提交的必填输出不补空值，节点输出校验报告缺项。无自定义输出的旧定义仍接收 `finish_task({})` 并保留 `text`/`data`。
- 角色工具组只映射到现有工具名：`read_file`、`glob`/`grep`、`write_file`、`apply_patch`、`shell`/`shell_stop`、`ask_user`。`agentManage` 与 `graphEdit` 只在运行时的成员管理或图编辑作用域内绑定对应工具，见[动态执行](2026-12-17-dynamic-agent-execution.md)与[运行时图编辑](2026-12-17-runtime-graph-editing.md)。模型能请求的工具仍受运行时的当前工程 grants 约束；只读角色即使伪造写入调用，也会因工具未绑定或工程撤权而被拒绝。
- 角色库条目带当前 `value` 定义；工程角色可新建、编辑并覆盖当前定义、复制为独立角色、发布全局、查看引用和删除，不保留或选择历史版本。编辑器覆盖工具组、输入/输出/上下文行和完整 JSON；复制同一模板生成两个工程角色，修改一个的提示词不会影响另一个。内置新增只读审查者与代码编写者两个示例，原有内置模板不改动，避免旧工作流端口变化。
- 角色库负责当前定义与引用管理；资源收敛边界见[统一画布和运行时隔离](../architecture/2026-12-19-unified-workbench.md)。独立执行的边界见[移除 Agent 试运行](../simplification/2026-12-18-remove-agent-trial.md)。

## Alternatives considered

- 把输入和输出端口配置放在 Agent 节点上而不是角色定义里。这样同一角色在不同节点可以有不同的参数名，但角色库和工作流无法复用端口语义，复制角色也会复制出不一致的节点配置；改为由角色定义声明端口，节点只负责连接、常量和覆盖模型/工具。
- 用模型的自然回复推断命名成果。文件清单、计划、工作树等成果需要明确来源和缺项检查；只读回复文本无法判断是否真正提交。采用 `finish_task({outputs})` 显式提交，并把未提交的必填输出当作失败。
- 直接修改现有内置角色模板来加入命名输出。旧工作流和模块依赖已有端口与提示词；改变它们会让旧图在严格校验或运行时表现变化。新增只读审查者和代码编写者两个示例，旧模板保持原样。

## Consequences

文本图普通节点的输入和输出规则由[终结正文](../architecture/2026-12-20-agent-final-text.md)更新。

自定义输入/输出的角色需要模型支持工具调用并保留 `finish_task`；模型不支持工具、关闭 `finish_task` 或声明必填输出但无法提交时，绑定或运行会报错。旧角色没有新字段时继续使用默认 `task → text/data` 端口。运行以角色原文作为[动态系统提示词](../architecture/2026-12-18-dynamic-system-prompts.md)的角色段。

上下文接口已接入[上下文池与共享记忆](2026-12-17-context-pools.md)：按访问权连接池端口，运行中自动注入与上下文工具按该权限工作。`agentManage` 与 `graphEdit` 在正式运行的成员管理或图编辑作用域内绑定管理工具。客户端按当前目录中的角色定义推导端口；目录缺少该角色时回退默认端口，节点携带旧固定版本字段不再影响解析。

## Testing

[角色引擎测试](../../../../packages/agent-node/tests/outputs.test.ts)覆盖端口、校验、`finish_task` 命名输出、缺项重试和能力限制；[任务拼装测试](../../../../packages/runtime/tests/agent-helpers.test.ts)与[工程角色测试](../../../../packages/core/tests/agent.test.ts)覆盖任务文本、端口驱动与工程角色字段；[运行集成](../../../../tests/integration/agent-run.test.ts)覆盖动态端口、任务拼装、命名输出映射与缺项定位；[客户端测试](../../../../packages/client/tests/agent.test.ts)覆盖端口推导、工具组与表单转换；[浏览器角色库用例](../../../../tests/e2e/agent.ts)覆盖复制/编辑/重开，以及 `text` 与 `verdict` 分别连线到结果节点。
