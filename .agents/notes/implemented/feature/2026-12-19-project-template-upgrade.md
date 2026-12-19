# Agent Note: 已保存工程的模板升级预览与三路合并

Status: implemented

## Problem

工程模板在创建时把角色与工作流复制到 `.weave/`。批次 C、D、E 更新了需求主持人、任务编排器、执行者、审查者等角色的系统提示词，旧工程仍保留创建时的旧提示词与旧工作流。按模板版本直接整体覆盖会丢掉用户自定义的系统提示词、工具、输入输出和工作流布局；只比较当前模板与工程副本同样无法区分“旧模板值”和“用户改动”。旧工程还可能删除模板角色、新增自己的角色或修改工作流结构，升级既不能恢复已删除的角色，也不能删除额外资源。界面需要先展示字段级差异再确认，且运行时不能依赖 git 或网络取得旧模板内容。

## Decision

模板版本与旧快照：

- 当前仓库中 `requirement-analysis`、`group-chat`、`software-development` 与 `agent-execution` 的工程模板版本为 `2`；`blank` 只内联无角色变化的主流程，保持 `1`。共享角色提示词随模板发布升级，引用它们的模板统一升版；`agent-execution` 的角色内容本次未变，旧工程只更新版本记录。
- 旧版本模板自包含快照放在 `templates/projects/legacy/<version>/`（当前为 `1`，提取自提交 `31e25ae`），包含 `projects/`、`agents/` 与 `workflows/`，由 `ProjectTemplates.legacy(id, version)` 在运行时读取。旧工作流在这批提交中没有内容变化，仍照常快照，使工作流与角色共用同一三路合并路径，不需要为“无变化”另设分支。
- 快照放在 `projects/` 下而不是独立的 `templates/legacy/`。桌面打包只允许 `templates/(agents|projects|workflows)/**/*.json`，放在项目模板目录内可随现有资源清单打包，无需修改并行维护的 `apps/desktop/**`。

只读预览与字段合并：

- `Projects.templateUpgradePreview(projectId)` 读取清单模板版本、当前模板、工程资源最新版本与对应旧模板快照；`Service.templateUpgradePreview` 原样委托，`GET /projects/:id/upgrade-preview` 返回结构化结果。
- 对模板声明的每个同名角色/工作流逐顶层字段做三路比较：工程值等于当前模板为 `current`；工程值等于旧快照值且当前模板已变化为 `upgradeable`；其余差异为 `custom`。当前模板与旧快照相同、工程值不同也归为 `custom`。比较与键顺序无关，数组与对象按实际值相等判断。
- `custom` 字段升级时原样保留，包括自定义系统提示词、工具、端口定义、流程布局等；`upgradeable` 字段写入当前模板值，新模板删除的字段从合并结果移除。资源状态汇总为 `upgradeable`、`custom` 或 `current`，并返回 `upgradeableFields`、`customFields`、`fields` 与工程当前资源版本。
- 只合并模板声明且在工程中同名的资源。工程删除的模板资源只报告 `missing`，不恢复；工程额外资源只报告 `extra`，不修改也不删除。
- 预览返回 `fromVersion`、`toVersion`、`outdated`、`state`、`legacyAvailable`、`canApply`、`summary`、`resources`、`skipped` 与可读 `message`。无模板、未知模板、已是最新、版本高于当前模板时返回只读空结果；仅当版本落后或存在可升级字段时进入 `upgrade-available`。
- 旧快照缺失时无法确认字段来源，所有与当前模板不同的字段按 `custom` 保留，状态为 `unavailable`，拒绝写入；只有工程内容已全部等于当前模板、仅版本记录落后时才允许只更新清单版本。这样不会把无法确认的自定义内容当成纯旧模板覆盖。

应用与写入安全：

- `Projects.applyTemplateUpgrade(projectId, { expectedVersion? })` 在工程写锁内重新读取并计算同一合并计划，避免预览后被并发保存的字段被覆盖。`expectedVersion` 是清单当前模板版本，不是工作区版本；不一致返回 `VERSION_CONFLICT` 并带 `currentVersion`。
- 只为仍有可升级字段的同名资源写新版本：角色追加完整历史；工作流升级保留升级前版本（常规工作流保存仍只保留最新版本，见[工程目录模型](../architecture/2026-12-17-project-directory-model.md)）。写入使用与新建工程一致的 `weave.resource/1` 文件，备注记录模板升级来源版本与目标版本。
- 同步更新 `.weave/project.json` 的 `template.version`、`template.name` 与 `updatedAt`；交接表、默认模型和工程其他字段不变。成功返回 `changes`、`preserved`、`skipped`、`manifestUpdated` 与 `noop`。
- 已是目标版本或没有可应用内容时返回 `noop: true`，不写资源版本或清单；重复应用幂等。写入中途失败时按已写资源与清单的原始内容回滚。
- 错误码稳定：未知模板 `TEMPLATE_NOT_FOUND`（404）；无模板、版本高于当前模板、或缺少旧快照且存在未确认差异 `TEMPLATE_UPGRADE_UNAVAILABLE`（400）；期望版本不符 `VERSION_CONFLICT`（409）。
- 引擎入口为 `POST /projects/:id/upgrade`，body 可带 `{expectedVersion}`；客户端方法为 `projects.upgradePreview` 与 `projects.applyUpgrade`。工程设置的“模板升级”区域显示模板标识、当前版本与目标版本，进入工程设置时读取预览并可通过“检查升级”重新检查，展示条目、字段差异与“自定义内容将保留”，有可应用内容时确认后刷新工程；无模板时隐藏此区域，已是最新时合并版本摘要，不可用时展示原因，错误保留页面。

## Alternatives considered

- **整体覆盖模板资源。** 实现最简单，能保证旧工程拿到新提示词，但会静默丢弃用户改写的系统提示词、工具、输入输出和工作流布局；改为字段级三路合并，只覆盖能确认等于旧模板的字段。
- **按版本号直接升级全部字段，或只比较当前模板与工程副本。** 前者把用户自定义也当旧模板覆盖；后者无法区分“工程字段等于旧模板值”和“用户主动改成别的值”。三路比较还要求旧模板快照可复现，因此保留 `legacy/<version>`。
- **把旧模板内容硬编码到 TypeScript 或运行时读 git。** 硬编码会与模板源重复并随每次发布改代码；读 git 在打包后的桌面端和复制到别处的工程上不可用。改为随仓库模板分发的 JSON 快照，由 `ProjectTemplates` 统一解析引用。
- **把快照放在 `templates/legacy/`。** 目录语义更直接，但现有桌面资源允许清单不包含该前缀，打包会失败；修改 `apps/desktop/**` 不属于本批所有权。放在 `templates/projects/legacy/` 下可被现有允许清单覆盖，旧快照也不会进入模板列表。
- **升级时跟随模板新增或删除资源。** 恢复用户删除的角色、删除用户新增的角色会破坏工程内容；改为只报告缺失/额外资源并合并同名资源。
- **让升级覆盖工作流结构。** 用户经常通过画布调整工作流，直接以模板结构覆盖会丢失修改；沿用同一字段规则，只有仍等于旧模板的顶层字段（如名称、图）才升级，布局等自定义字段保留。
- **只提示版本落后而不写入，或直接改清单版本号跳过合并。** 前者无法实际获得新提示词；后者会让清单声称已升级但内容仍是旧模板，并丢失后续升级依据；改为显式预览与确认后写入。
- **缺少旧快照时按全量覆盖或直接拒绝查看。** 全量覆盖违反保留自定义；“与当前不同即旧模板”无法证明来源。改为把差异列为自定义并拒绝写入，内容已等于当前模板时才仅更新版本。

## Consequences

旧工程可以在确认后获得新的角色提示词，同时保留用户自定义内容；变更角色保留版本历史，升级写出的工作流也保留升级前版本。已删除角色不会被恢复，额外角色和工作流结构改动不会丢失。清单版本只在成功合并后前进，重复应用不产生新资源版本。

模板维护增加一项发布动作：共享角色或工作流内容变化时，需要提升所有引用它的工程模板版本，并提交对应版本的旧快照；否则旧工程只能按无快照路径保留差异。`agent-execution` 本次没有内容变化但随发布统一为 v2，因此其 v1 工程会出现“仅更新版本记录”的升级。

旧快照缺失时，内容与当前模板不同的旧工程会保持 `unavailable`，无法通过升级写入新字段；需要补充对应版本快照后才能安全升级。升级只影响后续运行，已有运行快照、镜像和工作树不变。模板引用解析与旧快照加载见[@weave/projects](../../../../packages/projects/README.md#模板升级)；模板字段变化来源见[参与门槛](../bug-fix/2026-12-19-participation-threshold.md)、[澄清阶段](2026-12-19-clarification-and-plan-questions.md)、[验收证据](2026-12-19-structured-verification-evidence.md)与[角色上下文](../architecture/2026-12-19-role-context-and-read-only-spec.md)。

## Testing

[模板升级集成测试](../../../../tests/integration/template-upgrade.test.ts)覆盖新工程 v2 提示词、旧 v1 工程预览与应用、角色历史与工作流不变、自定义提示词与工作流布局保留、删除/新增角色与修改工作流结构、无模板/未知模板/已是最新/未受影响模板、旧快照缺失时的保留与拒绝、版本冲突和重复应用幂等。[模板测试](../../../../packages/projects/tests/project-templates.test.ts)覆盖 `projects/legacy/<version>/` 快照加载且不进入当前列表；[工程设置测试](../../../../packages/client/tests/projectSettings.test.ts)覆盖模板升级入口、字段差异、自定义保留、缺失/额外资源提示与只读/不可用状态。旧快照来源为提交 `31e25ae` 的 `templates/` 内容。
