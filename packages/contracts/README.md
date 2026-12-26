---
description: "定义工作台、服务端与拆出包共用的公开请求、响应和视图类型。"
kind: "package-reference"
---

# @weave/contracts

## 概述

[ProjectRunStart](src/projects.ts) 只包含工作流标识、可选标题和手动技能选择。运行材料来自已保存的定义。

`Snapshot.deliveries` 包含当前运行的 [ReviewedDelivery](src/delivery.ts) 列表。出口正文不作为受审凭据。概览与应用使用选中的 `deliveryId`。

运行快照的 `boards` 按帧和编排节点列出计划、团队代次、成员、消息、分派和工作树。计划的 `slot` 关联当轮编排槽。团队消息的 `sentAt` 可缺省，兼容不含发送时间的快照。公开帧的 `portLabels`、`feedbackCounts` 和历史槽的 `feedbackUsed` 见[运行快照](../../docs/backend/runs.md#2-启动与执行)。字段见 [TeamBoardView](src/runs.ts)。

模块目录以 `category` 分类，`kind` 区分组合与特殊模块，`expandable` 表示能否展开内部结构。内置组合的 `definition` 可复制到工程。

`SkillSelection.nodeId` 使用斜杠分隔的调用路径。根节点直接使用本地 ID。

只含类型的私有包，汇集工程、资源、运行、工具目录与交付的公开数据结构。客户端通过 `import type` 使用本包，[Core](../core/README.md) 及其他使用方从同一处引用。本包不含运行时导出，不读写工程文件、数据库或网络；校验、事务与持久化由实现包负责。

## 目录

- [使用本包](#使用本包)
- [类型分组](#类型分组)
- [依赖边界](#依赖边界)
- [开发备注](#开发备注)

## 使用本包

```ts
import type { PromptPreview, ProjectInfo, Snapshot, ToolLibrary } from '@weave/contracts';

function showSnapshot(snapshot: Snapshot) {
  return snapshot.graph.status;
}
```

客户端源码中只写 `import type`；类型在构建时擦除，不会把任何服务端实现带入浏览器产物。`@weave/core/public` 在兼容期转发本包的全部类型，并保留四个格式常量的值导出。

## 类型分组

运行摘要的 `failures`、`attempts` 提供[失败诊断](../../docs/backend/runs.md#24-失败节点保留与重试)，执行前副本只存于私有检查点。

| 文件 | 负责的数据结构 |
| --- | --- |
| [resources.ts](src/resources.ts) | 资源、工作区、供应商、模型、工作流与节点类型 |
| [project-model.ts](src/project-model.ts) | 工程引用、模板摘要、工程模块、最近工程与缺失依赖 |
| [catalog.ts](src/catalog.ts) | 运行目录与资源集合 |
| [runs.ts](src/runs.ts) | 运行摘要、公开快照与帧、轨迹、归档状态、审批与公开记忆视图 |
| [projects.ts](src/projects.ts) | 工程信息、工程表单、当前资源库命令与连接测试结果 |
| [tools.ts](src/tools.ts) | 工具目录、提示词预览及其请求 |
| [delivery.ts](src/delivery.ts) | 仓库状态、受审文件与交付仓库 |

总入口 [index.ts](src/index.ts) 只做类型转发，同时导出 `@weave/workflow`、`@weave/agent-node`、`@weave/tool` 和 `@weave/llm-api` 中被公开接口引用的底层类型。包内文件直接从定义文件导入，不绕回总入口。

资源类型中的 `version` 是当前正文的内部并发校验值，不表示可枚举的历史版本；公开类型不包含模板升级、局部重跑、固定资源版本或终端会话结构。终端会话类型由 `@weave/terminal` 与客户端请求层各自维护，不进入运行快照契约。

## 依赖边界

本包只引用 `@weave/workflow`、`@weave/agent-node`、`@weave/tool`、`@weave/llm-api`、`@weave/system-prompt` 的类型，不依赖 Core、HTTP、DAO 或任何运行实现。工具目录与提示词预览的显式类型接受实际实现的赋值检查；修改公开字段时同步核对实现与[类型样例](tests/examples.ts)。

## 开发备注

<details>
<summary>验证方式</summary>

`npm run check` 编译[公开类型样例](tests/examples.ts)，[运行时测试](tests/contracts.test.ts)确认模块没有值导出；[Core 契约兼容测试](../core/tests/contracts.test.ts)对照工具库、提示词预览、记忆授权与旧入口常量；[包边界测试](../../tests/integration/package-boundaries.test.ts)检查公开入口与依赖方向。可从仓库根目录执行 `node --import tsx --test packages/contracts/tests/*.test.ts`。

</details>
