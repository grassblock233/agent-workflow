# Agent Note: 让需求原文直接进入设计节点

Status: implemented

## Problem

必经的审查与章节提交把用户的设计流程固定在后端。使用章节索引还需要额外工具才能读取完整需求。

## Decision

保留[群聊](../feature/2026-12-17-group-chat.md)的议程、点名、收敛与裁决。需求预设先检查信息是否充分。主持人的终结正文原样送到普通设计节点。审查团由用户按需接入，独立获得材料，遵守[角色可见范围](2026-12-19-role-context-and-read-only-spec.md)。

[讨论处理器](../../../../packages/workflow-modules/src/multi-agent-debate/index.ts)在创建主持人、受邀成员和临时成员时统一补齐 `glob`、`grep` 和 `read_file`。模板已有的必需工具保持原样，新增工具按可选项绑定，纯文本成员模型仍能发言。每次操作由宿主检查工程权限和目录范围。

## Alternatives considered

仅修改内置模板会遗漏临时成员和工程已有角色，也会影响角色在讨论之外的用途。将授权范围限定在讨论实例，继续遵守[模块能力边界](2026-12-19-module-role-capability-boundary.md)。

为解释群聊结论而额外调用模型会增加等待时间，也无法准确还原历史依据。原先要求发言附上公开思考摘要的约定由[本机思考回看](../feature/2026-12-20-local-thinking-history.md)取代。主持人交给下游的最终正文保持独立。

把审查开关放在主持人内部会隐藏控制关系，用户难以选择何时放行需求和设计两个出口。

## Consequences

带工具的成员完成调用后才公开最终发言，其他成员不会自动收到文件原文或工具调用前的草稿。需要完整正文能装入模型上下文。写文件由显式工具执行。分支可直接在画布检查，增加审查时需同时约束两个出口。

## Testing

[群聊测试](../../../../tests/integration/group-chat.test.ts)核对三类角色的实际查阅结果、上下文隔离与拒读后的继续讨论。[公开发言测试](../../../../tests/integration/public-speech.test.ts)检查中间片段不会公开。[讨论集成测试](../../../../tests/integration/text-discussion.test.ts)覆盖充分简报、澄清、末轮裁决重启和可选审查退回。
