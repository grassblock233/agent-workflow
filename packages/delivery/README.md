---
description: "核验受审 Git 结果、读取受审文件并登记与导出规格文档。"
kind: "package-reference"
---

# @weave/delivery

## 概述

仓库查询可指定 `deliveryId`。应用前在写入保护范围内再次核对受审分支、当前分支、工作区和快进资格。

`@weave/delivery` 负责正式交付的仓库核验与文档导出：检查受审提交与基线、工作区、审查结论的身份关系，读取受审文件、差异、下载与 ZIP，处理应用到当前分支的确认与快进保护，并把正式规格文档登记到目标目录。它不决定运行是否可以交付或如何调度；受审结果与当前工作区由 Core 注入，事务、文件锁与提交后通知沿用宿主提供的数据库与协调器。

## 目录

- [使用本包](#使用本包)
- [受审结果与仓库](#受审结果与仓库)
- [文档导出](#文档导出)
- [开发备注](#开发备注)

## 使用本包

```ts
import { Database } from '@weave/dao';
import type { Workspace } from '@weave/contracts';
import { WriteCoordinator } from '@weave/tool-file';
import { Documents, Repositories } from '@weave/delivery';

const db = new Database(':memory:');
const locks = new WriteCoordinator();
const workspace = (id: string) => {
  const row = db.resource<Workspace>('workspaces', id);
  if (!row || row.deleted) throw Error('RESOURCE_NOT_FOUND workspaces/' + id);
  return row;
};
const repositories = new Repositories(
  db,
  workspace,
  (runId) => ({ version: 1, workspaceId: 'ws', delivery: undefined }),
  () => {},
);
const documents = new Documents(db, workspace, locks, () => {});
void repositories;
void documents;
```

包入口 [index.ts](src/index.ts) 导出 `Repositories`、`Documents` 与 `ReviewedRun`。Core 的 [Service](../core/README.md) 负责创建、关闭与组合它们；HTTP 只通过 Service 调用仓库与交付路由。

## 受审结果与仓库

`Repositories` 接收数据库、当前工作区查询、受审结果读取与交付变更通知。`ReviewedRun` 传递运行版本、工作区 ID 与受审交付读取结果；交付模块自己核对版本、基线、仓库根目录、受审分支（`codex/`）、审查候选与实际 SHA、祖先关系与快进条件。

仓库初始化与首次提交分别核对目录身份与确认值，见[仓库接口](../../docs/backend/api.md#10-仓库和受审文件)。仓库状态、文件、差异、下载与预览都从 Git 对象读取；应用到当前分支需要确认、当前分支与 HEAD 匹配且满足快进条件。命令回执、候选保存与结果提交复用 DAO 的命令边界，同一工作区根的 Git 写入串行排队。

## 文档导出

`Documents` 接收数据库、工作区查询、文件写入协调器与导出变更通知。`import` 创建设计规格版本，`read`/`designs`/`design` 读取指定工作区内的规格，`register` 由 Core 在检查点事务内传入工作区、运行 ID 与文档，登记目标代次与导出记录；`retry` 处理保留、覆盖、复制与重试，导出写入沿用共享 `WriteCoordinator`，不重新执行原运行。

## 开发备注

<details>
<summary>验证方式</summary>

[仓库测试](tests/repositories.test.ts)与[文档导出测试](tests/documents.test.ts)使用临时 Git 仓库、临时目录与内存数据库，不构造 Service；[工程交付集成](../../tests/integration/execution.test.ts)、[文件历史交付](../../tests/integration/file-delivery.test.ts)与[浏览器回归](../../tests/e2e/business.ts)覆盖审批、ZIP、预览与快进。可从仓库根目录执行 `node --import tsx --test packages/delivery/tests/*.test.ts`。

</details>
