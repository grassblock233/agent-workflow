# Agent Note: 拆出工程管理包 @weave/projects

Status: implemented

## Problem

工程管理此前集中在 `@weave/core` 的 `projects.ts`（1,701 行）及清单、资源、模板、本机状态几个实现文件。`ProjectDeps` 直接接收整个 `Library`、`Extensions` 处理器扩展、`Job` 与轨迹投影函数，工程测试必须创建完整 Service 与 HTTP 入口才能验证目录迁移、版本冲突或镜像读取。文件格式、资源库规则、运行镜像和运行含义相互缠绕：新增工程能力常要改动 Core 的服务编排，运行运行时的类型也无法被拆出的包复用。

## Decision

建立 `@weave/projects`，由它拥有工程目录与本机状态的数据规则，Core 保留应用服务、运行含义与事务调度。

- 格式常量、清单/资源/运行镜像读写、工程模板加载与 `LocalState` 迁入 `@weave/projects`。`@weave/core` 根入口继续导出 `Projects` 和 `LocalState`。根入口与 `@weave/core/public` 都转发四个格式常量。
- 工程模板的旧版本快照读取、字段级三路比较与升级应用由 `Projects.templateUpgradePreview` 与 `Projects.applyTemplateUpgrade` 承担，Core 只转委托；规则与取舍见[模板升级](../feature/2026-12-19-project-template-upgrade.md)。
- `Projects` 类迁入本包，负责创建、打开、更新、复制件处理、目录迁移、版本化工作流/角色/模块、资源库导入发布与引用替换、工程目录合并、缺失依赖检查，以及运行镜像的读写与来源核验。
- `ProjectDeps` 只接收窄接口：`db` 收窄为 DAO 的 `resource`、`list`、`publish`、`runs`；`store` 提供当前工作区、目录、发布工作区与全局角色模板、凭据可用性；默认授权与内置工具清单由 Core 传入；`form`、`builtinModules`、`modulePorts` 由 Core 复用当前处理器、扩展与图解析逻辑；保留 `validate`、`hasClientFixture`、`workspacePolicyChanged`、`log` 回调。
- 本包只引用 `@weave/contracts`、`@weave/dao`、`@weave/workflow`、`@weave/agent-node`，不导入 Core、HTTP 或 Runtime。包边界测试在 `@weave/projects` 出现后自动开启 P2 方向规则。
- 运行含义留在 Core：`Service.projectRunView`、`projectRunTrace`、`removeProjectRun` 负责实时快照、轨迹投影与删除校验；`Service.loadProjectRun` 与 `saveRunModule` 从镜像恢复运行。`Projects.writeRun` 接收摘要与 `unknown` 快照，写入失败只记诊断；`Projects.readRunAnywhere` 返回经外部清单、工作区 ID、文件 ID 与快照工作区 ID 核验的 `{projectId, snapshot: unknown}`，由 Core 校验后作为 `Job` 使用。
- 运行列表仍由 `Projects.runs` 合并 DAO 摘要与镜像摘要并标记 `live`，因为它只读取摘要，不构造运行投影；`Projects.info` 与运行路由继续使用同一结果。

## Alternatives considered

- 只把文件辅助函数迁出，`Projects` 留在 Core。第一步可以这样做，但工程测试仍需构造 Service，`Library`、处理器扩展与运行类型的反向依赖没有消除，也无法独立验证迁移与资源库规则。
- 给 `Projects` 传入整个 `Library` 或 Service，或复制一份处理器注册表。这样会把 Core 的凭据、扩展与调度依赖重新带入新包，包边界测试会把反向引用判为违规，也容易产生两份注册表。
- 把运行投影、轨迹与 `Job` 一并迁入 `@weave/projects`。投影依赖运行时内部状态，会把执行环境提前拖进本包，与 P4 的 Runtime 边界冲突，并让工程包承担运行语义。
- 为运行历史另建包。历史文件是工程目录格式的一部分，它的写入时机与提交边界由 Core 控制；单独成包只会拆散同一份镜像封套的读写与来源核验。

## Consequences

`Projects` 可以在临时目录、临时 SQLite 与注入的窄接口下独立测试，Core 仍是唯一决定运行提交、调度、投影和事件的地方。工程目录与资源库的行为集中在同一包，后续调整迁移或资源版本规则不再需要修改 Core 的运行时。

Core 适配器必须保持原有可见行为：目录授权默认值、工具名校验、草稿校验放行范围、资源库错误码、迁移与创建失败时的补偿顺序，以及镜像写入失败只记日志。注入的 `form` 与模块元数据在 Core 中使用当前处理器和扩展，修改业务模块注册方式时只需更新 Core 适配。`Projects.runs` 仍读取 DAO 中的运行摘要与工程镜像摘要；快照、轨迹和删除的语义只在 Core 实现，新增历史功能时按这一分工放置。

## Testing

[文件测试](../../../../packages/projects/tests/project-files.test.ts)、[本机状态测试](../../../../packages/projects/tests/local-state.test.ts)与[模板测试](../../../../packages/projects/tests/project-templates.test.ts)覆盖目录读写、版本解析、凭据权限与模板加载；[工程管理测试](../../../../packages/projects/tests/projects.test.ts)在临时目录、临时数据库与手写窄接口下覆盖生命周期、迁移与回滚、资源与资源库、目录合并、缺失依赖、运行镜像来源核验。[工程测试](../../../../packages/core/tests/projects.test.ts)与[工程路由集成](../../../../tests/integration/projects.test.ts)覆盖模板复制、复制件另存、迁移回滚、资源版本与运行镜像的实时/文件区别；[文件历史交付测试](../../../../tests/integration/file-delivery.test.ts)覆盖镜像来源核验与历史读取；[基线恢复测试](../../../../tests/integration/baseline-recovery.test.ts)覆盖旧样本在迁移后的恢复、回执重放与只读历史。
