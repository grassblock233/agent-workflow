# Agent Note: 提取共享公开契约包

Status: implemented

## Problem

公开请求、响应和视图类型此前定义在 `@weave/core` 的 `public.ts` 与 `project-types.ts` 中。客户端只通过 `import type` 引用 `@weave/core/public`，但它仍依赖 Core 包；后续拆出的工程、HTTP 与运行环境包若继续引用 Core 才能获得这些类型，会形成反向依赖，无法独立测试。`ToolLibrary`、`PromptPreview` 由 `ReturnType` 从服务端实现推导，`MemoryEntry` 定义在记忆池实现文件，类型来源与实现绑定，整块复制会把内部依赖带入新包。

## Decision

本文涉及的工作树与受审交付相关契约以[共享工作区决策](2026-12-26-shared-workspace.md)为准。其余约束继续适用。

新增只含类型的私有 workspace `@weave/contracts`，作为客户端、Core 与拆出包共用的公开数据结构来源。

- `resources.ts` 定义资源、工作区、供应商、模型与节点类型；`project-model.ts` 定义工程引用、不带版本的模板摘要、模块和缺失依赖；`catalog.ts` 组合运行目录；`runs.ts` 定义运行摘要、公开快照、轨迹、归档状态、公开记忆视图与审批类型；`projects.ts` 定义工程信息、工程表单与当前资源库命令；`tools.ts` 定义工具目录、提示词预览及其请求；`delivery.ts` 定义仓库与受审文件。
- `tools.ts` 显式声明 `ToolLibrary` 与 `PromptPreview`，实现按公开返回类型编译，兼容入口与 Contracts 之间保留双向可赋值检查；`MemoryEntry` 按公开字段定义，记忆池实现引用同一类型。`ToolLibrary`、`PromptPreview` 不再使用 `ReturnType` 推导。
- `index.ts` 只做类型导出，并转发 `@weave/workflow`、`@weave/agent-node`、`@weave/tool`、`@weave/llm-api` 的既有公开类型。包内文件直接从定义文件导入，不绕回总入口。
- `@weave/core/public` 转发 Contracts 的全部类型，并单独保留 `PROJECT_FORMAT`、`RESOURCE_FORMAT`、`RUN_FORMAT`、`LOCAL_FORMAT` 四个值导出；`@weave/core` 根入口保留原有工程类型与常量导出。兼容入口只转发，不重复定义。
- 客户端改为从 `@weave/contracts` 导入类型，包清单不再声明 `@weave/core`。浏览器产物只包含类型擦除后的客户端代码，不引入 Core、Express、SQLite 或文件系统实现。
- 包边界测试扫描工作区源码，检查公开入口、清单依赖、值依赖环与含类型依赖环，实际工作区须启用 P1 至 P5 全部规则，避免遗漏包时静默跳过对应检查。

## Alternatives considered

- 让后续拆出的包继续从 `@weave/core/public` 引用类型。客户端在兼容期可以这样做，但新包对 Core 的类型引用仍会在依赖图中形成反向边，阻止 Core 再引用新包，也会让包边界测试把类型引用当作合法依赖放行，违背拆包目的。
- 每个包各自复制一份公开类型。短期没有跨包改动，长期客户端、HTTP 与服务端对同一响应字段会各自演化，类型检查无法发现结构分叉。
- 把实现一起放进 Contracts。工具目录与提示词预览依赖工具工厂、业务模块定义与凭据解析；放进去会让 Contracts 依赖 Core 及大量业务包，客户端也可能把 Node 实现带进构建产物。
- 只保留 Core 兼容入口，不切换客户端。这样第一轮改动更少，但客户端仍在清单上依赖 Core，无法验证“客户端不依赖服务端实现”的边界；切换本身只改类型导入与包清单，可独立提交与回退。

## Consequences

客户端与服务端实现共享同一组公开字段，拆出包可以直接声明对 Contracts 的依赖而不引用 Core。Contracts 是纯类型包，运行时模块为空，不持有状态，也不参与事务、校验或序列化。

资源类型中的 `version` 只表示当前正文的内部并发校验值；公共类型不包含历史版本列表、固定资源版本、模板升级或局部重跑类型。终端会话与 Git 清单类型由 `@weave/terminal`、Core 与客户端请求层各自维护，不进入运行快照契约。

Core 的 `public.ts`、`project-types.ts` 与根入口同时作为兼容转发；修改公开类型时需确认兼容入口仍然导出，直到调用方全部迁移。项目格式常量已由 [@weave/projects](../../../../packages/projects/README.md) 定义，Core 入口继续转发四个值。新增与删除类型会改变客户端、HTTP 和服务端的共同构造面，需要同步检查属性测试与快照。包边界测试以源码解析结果为准，移动文件或改变入口时先更新包清单与 `exports`。

## Testing

`npm run check` 编译[公开契约样例](../../../../packages/contracts/tests/examples.ts)，避免用样例自身的字段值验证手写常量。[运行时测试](../../../../packages/contracts/tests/contracts.test.ts)验证模块没有值导出；[Core 契约兼容测试](../../../../packages/core/tests/contracts.test.ts)对照工具库、提示词预览、记忆授权与旧入口常量；[包边界测试](../../../../tests/integration/package-boundaries.test.ts)验证公开入口、依赖声明与值/类型依赖方向。客户端生产构建与[浏览器回归](../../../../tests/e2e/README.md)验证类型切换未改变界面行为。
