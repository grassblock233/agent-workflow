# Agent Note: 模块内部受约束角色不继承技能与 MCP 绑定

Status: implemented

## Problem

工作流模块以只读或无工具角色调用模型：主持人、讨论成员、设计编写者、编排器和任务执行独立审查者通过 `readonlyRole` 或内联工具过滤限制可用内置工具。过滤只处理 `tools` 与 `optionalTools`，角色模板上显式绑定的 `skills` 与 `mcp` 仍然保留。运行时随后按绑定准备能力，把固定技能正文写入系统提示、注册 `skill` 加载器，并按需暴露 `mcp__*` 业务工具。于是模块内的只读/无工具角色仍可能加载技能或调用 MCP，违背模块边界的上下文与权限预期；按提示词要求“只读”无法阻止这类工具。

## Decision

[共享角色构造](../../../../packages/workflow-modules/src/shared/index.ts)新增 `stripCapabilities` 并让 `readonlyRole`、`restrictedRole` 默认清除 `skills` 与 `mcp`，只保留受约束的工具集合。需要授权的扩展点收敛为构造函数的显式 `CapabilityGrant` 参数，默认不授予；模块不通过配置字段或角色模板隐式放开。能力绑定在进入运行时的 `prepare` 之前已被移除，因此不会注入固定技能正文、技能目录、`skill`/`read_skill_resource` 加载器或 `mcp__*` 工具。

受约束角色清单：

- 需求分析：需求主持人、需求审查主持人、参与成员与设计编写者使用 `readonlyRole`，不继承能力绑定；见[需求分析](../../../../packages/workflow-modules/docs/requirement-analysis.md)。
- 主持式讨论与群聊：主持人使用 `readonlyRole`，模板成员使用 `readonlyRole(role, false)`，主持人、模板成员与临时成员在讨论实例中按需补齐只读文件工具，临时成员同样只公开最终正文；见[主持式讨论](../../../../packages/workflow-modules/docs/multi-agent-debate.md)。
- 任务编排：编排器按调用限制工具，冲突时的例外见[编排器合并与总结](2026-12-21-supervisor-integration.md)。见[任务编排](../../../../packages/workflow-modules/docs/task-planning.md)。
- 任务执行：独立审查者改用 `restrictedRole`，仅保留 `read_file`、`grep`、`glob`、`shell`、`ask_user` 与模块审查工具，不继承能力绑定；执行者在任务调用中使用受约束的工作工具。见[任务执行](../../../../packages/workflow-modules/docs/task-execution.md)。

需要技能或 MCP 工具的审查角色应使用画布上的普通 Agent 节点（或普通角色调用），而不是绑定在模块内部受约束角色上。工作台角色说明同步标注这一点，见[工作台指南](../../../../docs/guides/workbench.md#52-agent-节点库)。能力授权与恢复的其余规则不变，见[能力授权与恢复](2026-12-19-capability-authorization-and-recovery.md)；模块输入裁剪见[按角色裁剪业务输入](2026-12-19-role-context-and-read-only-spec.md)。

## Alternatives considered

- 只过滤 `tools`/`optionalTools`，保留模板能力绑定：实现最小，但运行时会把固定技能正文和加载器注入模块只读角色，任务审查者还能按需加载 MCP 业务工具；在角色构造处清除绑定才能让“只读/无工具”约束落到真实工具列表。
- 给 `AgentDefinition` 增加“禁止能力”开关，由模块设置：会把模块内部策略扩散到角色契约和工程文件格式，且需要修改 Agent Node、运行时和工程镜像校验；用共享构造函数默认清除，保留显式白名单，影响面更小。
- 在模块配置里新增允许绑定列表：当前没有模块需要受约束角色使用能力工具；保留代码级 `CapabilityGrant` 扩展点已足够，避免把绕过边界的入口暴露给工作流编辑者。

## Consequences

模块内部受约束角色的模型请求不再出现 `skill`、`read_skill_resource` 或 `mcp__*` 工具，固定技能正文不会进入系统提示；即使模板绑定了必需技能或 MCP，模块角色也照常运行。普通 Agent 节点仍按角色绑定加载技能与 MCP，行为不变。代价是原本把技能/MCP 绑在模块审查模板上的配置不再生效，需要改用普通 Agent 节点承载能力；任务执行独立审查者也不能再通过 MCP 工具取证。显式 `CapabilityGrant` 为将来确有需要的受约束角色保留白名单出口。

## Testing

需求测试（历史用例见 `a092159`）给需求主持人、审查主持人与设计编写者模板绑定技能与 MCP，确认整个模块流程的工具列表不含 `skill`/`mcp__*` 且固定技能正文不注入。[讨论输入测试](../../../../tests/integration/context-inputs.test.ts)给讨论主持人与模板成员绑定同样能力，确认主机与成员请求都不暴露能力工具。[执行测试](../../../../tests/integration/execution.test.ts)给任务执行审查者绑定技能与 MCP，确认 `submit_review` 请求不含能力工具与固定正文；同一模板放在普通 Agent 节点时仍出现 `skill`、`mcp__mock__load_tools` 和固定技能正文。
