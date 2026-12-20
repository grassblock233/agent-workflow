---
description: "核验受审 Git 结果、读取受审文件。"
kind: "package-reference"
---

# @weave/delivery

## 概述

仓库查询可指定 `deliveryId`。应用前在写入保护范围内再次核对受审分支、当前分支、工作区和快进资格。

受审结果由 Core 从本机运行记录读取。仓库核验与文件读取只使用受审提交、基线与当前工作区。

## 目录

- [使用本包](#使用本包)
- [受审结果与仓库](#受审结果与仓库)
- [开发备注](#开发备注)

## 使用本包

```ts
import { Database } from '@weave/dao';
import type { Workspace } from '@weave/contracts';
import { Repositories } from '@weave/delivery';

const db = new Database(':memory:');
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
void repositories;
```

包入口 [index.ts](src/index.ts) 导出 `Repositories` 与 `ReviewedRun`。Core 的 [Service](../core/README.md) 负责创建、关闭与组合它们；HTTP 只通过 Service 调用仓库与交付路由。

## 受审结果与仓库

`Repositories` 接收数据库、当前工作区查询、受审结果读取与交付变更通知。`ReviewedRun` 传递运行版本、工作区 ID 与受审交付读取结果；交付模块自己核对版本、基线、仓库根目录、受审分支（`codex/`）、审查候选与实际 SHA、祖先关系与快进条件。

仓库初始化与首次提交分别核对目录身份与确认值，见[仓库接口](../../docs/backend/api.md#10-仓库和受审文件)。仓库状态、文件、差异、下载与预览都从 Git 对象读取；应用到当前分支需要确认、当前分支与 HEAD 匹配且满足快进条件。命令回执、候选保存与结果提交复用 DAO 的命令边界，同一工作区根的 Git 写入串行排队。

## 开发备注

<details>
<summary>验证方式</summary>

[仓库测试](tests/repositories.test.ts)检查快进保护。[镜像测试](../../tests/integration/file-delivery.test.ts)验证文件历史不能授予仓库权限。

</details>
