# Agent Note: 独立出受审交付包 @weave/delivery

Status: implemented

## Problem

交付模块此前位于 `@weave/core`：`repositories.ts` 通过 `Library` 取数据库与当前工作区，用 `load(id)` 得到完整 `Job` 再调用 `reviewedDelivery`；`documents.ts` 的 `register(job, doc)` 从运行内部读取工作区 ID、运行 ID 与工程路径。交付测试只能通过完整 Service 与调度流程构造受审结果，无法只带临时 Git 仓库、临时数据库与受审结果夹具验证仓库核验、文件读取、文档导出与冲突恢复。

## Decision

本文涉及的工作树隔离、合并及交付以[共享工作区决策](2026-12-26-shared-workspace.md)为准。其余约束继续适用。

[多项受审交付](2026-12-20-review-chain.md)由调用方明确选择，仓库适配器核对返回记录与请求身份。

先把仓库查询、仓库状态、受审文件读取与文档导出移入 `packages/core/src/delivery/`，解除对运行内部状态的访问，再按四项条件评审并提取为 `@weave/delivery`。

- `Repositories` 只接收数据库、当前工作区查询、受审结果读取 `(runId, deliveryId?) => ReviewedRun` 与变更通知。`ReviewedRun` 传递运行版本、工作区 ID 与原始受审读取结果；版本冲突、交付存在性、基线、仓库根目录、`codex/` 分支、审查候选与实际 SHA、祖先关系、快进条件与结果提交仍由交付代码核对。
- Core 的适配器在 `deliveryRun` 中保留“先查实时运行、再回退工程镜像”的来源选择，在 `reviewedRun` 中调用运行投影取得受审结果；交付模块不再导入 `Job`、`Library` 或 `reviewedDelivery`。
- `Documents` 只接收数据库、当前工作区查询、共享 `WriteCoordinator` 与导出变更通知。`register` 改为接收 `{workspaceId, runId, workspace, document}`，由 Core 在检查点事务内传入这些值和文档；`import`、`read`、`designs`、`design`、`retry`、目录代次与导出写入沿用原有 `WriteCoordinator` 与数据库事务。
- 四项建包条件均满足：交付可在临时 Git 仓库、内存数据库、临时目录与手写工作区/受审结果夹具下测试；交付包只依赖 `contracts`、`dao`、`tool-file`、`workflow-modules`，不导入 Core、Projects、Runtime 或 HTTP；继续复用现有数据库事务、文件锁、命令回执与提交后通知，没有第二个事务或调度中心；`Repositories`、`Documents` 与 `ReviewedRun` 是清晰入口，不暴露 Service 或可变运行状态。
- 提取为 `@weave/delivery` 后，Core 从包入口导入并构造 `Repositories` 与 `Documents`；HTTP 仍通过 Service 调用仓库与交付路由，普通用户的交付入口不变。包边界测试在 `@weave/delivery` 出现后启用 P5 规则。

## Alternatives considered

- 保留 Core 内部目录，不新增 workspace。目录内聚已能完成大部分解耦，但交付测试仍需从 Core 导入实现；提取后可在不构造 Service 的情况下用临时 Git 与数据库验证仓库和文档规则，依赖方向也能由包清单和边界测试固定。
- 继续传入完整 `Job` 或 `Library`。这会让交付包依赖运行内部状态与资源库，受审结果与当前工作区来源无法替换为夹具，也会与 Runtime 的 `Job` 所有权冲突，不满足建包条件。
- 把交付放进 HTTP 包。仓库和文档导出使用数据库、文件锁与命令回执，属于应用与存储职责；放进传输包会让 HTTP 依赖 DAO 并持有事务。
- 再拆成仓库包与文档包。两类实现共享受审运行版本、工作区授权与数据库事务，当前规模下拆成两个 workspace 只会增加入口与依赖声明，尚未出现独立演化或复用需求。

## Consequences

交付模块可在临时 Git 仓库、内存数据库、临时工程目录与手写 `ReviewedRun` 下独立测试；受审结果、当前工作区与数据库事务由 Core 注入，交付代码继续执行身份、版本、仓库与 Git 校验。Core 的 `deliveryRun`/`reviewedRun` 适配器保持原有镜像回退与脱敏来源，`Documents.register` 的调用方需显式传入工作区、运行 ID 与文档。

`@weave/delivery` 依赖 `contracts`、`dao`、`tool-file` 与 `workflow-modules`；修改受审交付字段或错误码时同步检查 Core 的适配器、HTTP 路由与接口文档。提取不改变用户入口：应用到当前分支仍需确认与快进校验，导出重试不会重跑 Agent 或触发交接。

## Testing

仓库测试（原 `packages/delivery/tests/repositories.test.ts`）使用临时 Git 仓库与内存数据库覆盖状态、受审文件、差异、ZIP、确认与版本校验、快进应用、重复应用与无效受审结果；文档导出测试（历史实现见 `a092159`）覆盖导入、读取、登记导出、冲突保留/覆盖/复制与重试及运行通知；执行与交付（原 `tests/integration/execution.test.ts`）、文件历史交付（原 `tests/integration/file-delivery.test.ts`）、[工程集成](../../../../tests/integration/projects.test.ts)与[浏览器工程交付](../../../../tests/e2e/business.ts)覆盖审批、交接、ZIP、预览、历史读取与快进保护。
