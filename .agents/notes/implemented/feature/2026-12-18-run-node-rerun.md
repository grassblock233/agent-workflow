# Agent Note: 以新运行记录复用上游节点并局部重跑

Status: implemented

## Problem

任务 11 要求可以从指定节点重跑或只试跑单个节点，复用已经完成的有效成果，并在执行前检查上游输入、资源版本和可能重复的外部操作。原有 `rerun` 只允许失败运行从头重来，既不能保留已完成的前置节点，也无法阻止未知写入被重放；直接原地改写原运行又会破坏历史记录和外部效果审计。运行记录需要保留原运行不变，新运行能追溯到重跑来源。

## Decision

工程工作流保存、调用与修订号展示见[工作流单份保存](../simplification/2026-12-18-single-workflow-save.md)。

[Core 服务](../../../../packages/core/src/service.ts)新增 `rerunPreview(projectId, runId, {slotId, only?, inputs?})` 与 `rerunFrom(projectId, runId, {slotId, only?, inputs?, expectedVersion})`，工程路由为 `POST /projects/:id/runs/:runId/rerun-preview` 与 `POST /projects/:id/runs/:runId/rerun`。预览与执行共用同一份规划逻辑；执行只新增运行记录，原运行快照与文件不变。

- 目标定位只支持根帧槽：`slotId` 不在根帧槽中时分别报 `SLOT_NOT_FOUND`、`SLOT_NOT_IN_ROOT`（子帧）或 `UNSUPPORTED_FRAME`（根帧历史）。模块内部由处理器直接发起的审查等步骤不是图节点槽，不能单独重跑。
- 重置集合是目标节点加沿所有边可达的后代；`only` 时只重置目标，其余后代在新运行中为 `skipped`。非重置槽必须处于终态，否则预览列出 `RUN_ACTIVE` 并阻塞；保留的 `completed`/`skipped` 槽克隆原槽（保留 slot id、输出、状态、子帧与 past），`failed`/`blocked`/`cancelled` 的非重置槽转为 `skipped` 并移除等待与子帧，使新运行可以收尾。
- 目标输入优先取原目标槽的 `input`；没有原输入时合并常量与来自已完成且未重置上游的入边数据，遵循 `when`/`case` 语义，控制边不阻塞显式重跑；再按端口合并 `inputs` 覆盖并用 `shape`/`checkValues` 校验。缺失必填端口报 `MISSING_INPUT`（含 `ports`），类型或额外端口不合法报 `INVALID_INPUTS`。输入可经 `inputs` 补充，不必重跑上游。
- 缺失文件：扫描目标输入与可复用槽输出中 `File`/`Directory` 类型的路径，按当前工作区解析并检查存在与可读；缺失报 `MISSING_FILE`（含节点、端口、路径），提示补充 `inputs` 或改从上游节点重跑。只扫描根帧，不深入子帧。
- 外部操作：按操作来源槽及其子树把操作归入重置集合或保留集合。重置集合内状态既非 `confirmed` 也非 `absent` 的操作报 `UNRESOLVED_OPERATION`（含操作、来源根节点与嵌套来源）并阻塞，必须先核对；已确认的操作只作为 `operations.repeated` 提示重跑可能重复。保留集合的操作复制到新运行，重置集合的旧操作不复制。
- 反馈边：当反馈边源在重置集合内而目标不在时，重放反馈可能改变未重置的上游，报 `FEEDBACK_PARTIAL_RERUN`；整条反馈环都在重置集合内时允许。根帧 `history` 清空、轮次从 1 开始。
- 资源与授权：新运行沿用原运行的固定工作流、图与目录，保证复用槽与图结构一致；工作区条目刷新为当前工程工作区，使 `Runtime.current()` 通过并以当前 grants 执行新节点。预览的 `changes` 报告工作流版本、工作区路径/设置与授权变化（`workflowVersion` 恒给出，其余有变化才给出），工作区失效时分别报 `WORKSPACE_REVOKED` 或 `INVALID_DIRECTORY`。授权变化本身不阻塞，执行到被吊销工具时由引擎报 `TOOL_REVOKED` 且不产生新运行。
- 新运行：新 `run.id`、`title` 追加“从「节点」重跑”或“试跑「节点」”后缀、`Summary.rerunOf = {runId, slotId, node, label?, only?}`、`trace` 第一条为 `rerun.created`（含原运行、旧/新槽、节点、模式与复用/重置/跳过节点集合）。`startInputs`、`handoff`、`shellPolicy` 沿用；交互、实例、成员作用域、上下文与清理状态不复制，`contexts` 由新运行重新初始化；保留槽的 `child`/`past` 保留。重置槽使用新 slot id、`round: 1`、空 `state`，只有目标槽带候选输入。
- 版本校验使用原运行当前版本：`expectedVersion` 不符返回 `VERSION_CONFLICT`（HTTP 409）；兼容性沿用检查点格式，旧格式报 `INCOMPATIBLE_CHECKPOINT`。原运行在数据库不存在时可从 `.weave/runs` 文件读取，只接受属于当前工程的运行。

## Alternatives considered

- 原地回退原运行到目标节点再执行：快照和槽位可以直接复用，但会丢失原运行完整历史，外部操作和交付证据也被覆盖；改为创建新运行并用 `rerunOf` 关联。
- 只允许失败运行整体重新运行：实现最简单，但无法复用有效成果，也无法回答“从审查节点重跑”；改为对任意终态根帧槽做局部重跑。
- 重跑时重放全部上游：语义最直接，却会重复文件写入和命令执行；改为保留已完成/已跳过上游，只重置目标与后代，并对未知写入与部分反馈环显式阻塞。
- 在预览阶段阻止所有授权变化：更保守，但用户可能只是调整了不相关工具授权；改为提示变化并按当前授权执行，实际越权由运行时失败。
- 使用当前工作流与当前角色版本重建目标子图：能应用新编辑，却可能与保留槽的输出、端口和版本不一致；改为沿用原运行固定的工作流与目录，运行结束仍可在新工作流中整体重跑。

## Consequences

局部重跑只支持根帧节点槽，子帧槽和根帧历史槽被拒绝；模块内部通过 Agent 调用完成的审查步骤不能单独重跑。新运行不复制上下文、实例、成员作用域与清理记录，`run`/`subgraph` 范围池会重新初始化，工程/工作流池按磁盘内容继续；保留槽的局部池状态不会带回。缺失文件检查只覆盖根帧目标输入与可复用槽输出；未知操作只检查重置集合，保留槽中未决的操作会随操作记录复制到新运行。工作流版本变化只是提示，不会切换到新版本。`only` 模式的后代按所有边可达计算，后代全部跳过时可能没有根出口输出；单节点结果在目标槽与轨迹中查看。`.weave/runs` 文件回退依赖运行快照完整；若工作区目录被改到不含该工程清单的位置，新运行仍可写入数据库/快照，但镜像文件不会落到新目录。

## Testing

[局部重跑集成测试](../../../../tests/integration/rerun.test.ts)覆盖：从中间节点重跑复用上游、重跑目标与后代且原运行不变、版本冲突；`only` 试跑与后代跳过；上游失败后从待执行目标重跑并补充输入、失败槽转为跳过；无原输入时按上游重算与控制边跳过节点重跑；目标输入与上游输出缺失文件；反馈环部分重跑拒绝与整环放行；活动运行与根帧/子帧槽定位；工作区 grant/路径变化提示与失效阻塞；未核对操作阻塞、核对后作为重复提示放行；HTTP 路由；以及从 `.weave/runs` 文件读取原运行与跨工程拒绝。客户端[运行视图测试](../../../../packages/client/tests/runLogic.test.ts)覆盖重跑预览可执行性、输入合并/格式化与提示文案。
