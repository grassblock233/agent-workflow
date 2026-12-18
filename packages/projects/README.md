---
description: "读写工程目录的清单、版本化资源、运行镜像、模板与本机状态。"
kind: "package-reference"
---

# @weave/projects

## 概述

`@weave/projects` 提供工程目录与本机状态的持久化原语：`.weave/` 清单、版本化资源文件、运行镜像、工程模板加载，以及 `recent.json` 与凭据文件。它只处理文件格式、目录校验与身份比对，不决定运行是否可以调度、事件是否发布或工具如何授权；这些由 [Core](../core/README.md) 及其他服务组件负责。工程目录与迁移规则见[工程与欢迎页](../../docs/guides/projects.md)。

## 目录

- [使用本包](#使用本包)
- [文件格式与入口](#文件格式与入口)
- [本机状态](#本机状态)
- [开发备注](#开发备注)

## 使用本包

```ts
import { PROJECT_FORMAT, LocalState, tryManifestAt, weaveDir } from '@weave/projects';

const state = new LocalState(); // 省略目录时仅保存在内存中
state.touchRecent({ projectId: 'p1', path: '/tmp/example', name: '示例工程' });
console.log(PROJECT_FORMAT, weaveDir('/tmp/example'), tryManifestAt('/tmp/example'));
```

包入口 [index.ts](src/index.ts) 导出格式常量、文件读写、模板加载与本机状态。跨包使用时只从 `@weave/projects` 导入。

## 文件格式与入口

| 模块 | 职责 |
| --- | --- |
| [format.ts](src/format.ts) | `PROJECT_FORMAT`、`RESOURCE_FORMAT`、`RUN_FORMAT`、`LOCAL_FORMAT` 四个格式值 |
| [project-files.ts](src/project-files.ts) | 原子写入、清单与资源/运行镜像解析、目录定位与错误映射 |
| [project-templates.ts](src/project-templates.ts) | 从 `<templates>/projects/*.json` 加载工程模板，解析内联或引用的角色与工作流 |
| [local-state.ts](src/local-state.ts) | 最近工程列表与凭据文件；省略目录时仅保存在内存 |

工程清单使用 `weave.project/1`，版本化资源使用 `weave.resource/1`，运行镜像使用 `weave.run/1`，本机状态使用 `weave.local/1`。资源 ID 由 `safeId` 校验，写入通过临时文件改名完成。读取不完整的资源或运行文件时跳过该文件，其余条目仍可访问。

## 本机状态

`LocalState` 的目录包含 `recent.json` 与权限为 `0600` 的 `credentials.json`。最近列表只引用工程 ID 与路径；读取时以对应目录的工程清单核验 ID，缺失或 ID 不同的目录显示为不存在。删除最近记录只更新本机列表，不删除工程目录。凭据与工程文件分开保存，不进入 `.weave/`、模板或运行镜像。

## 开发备注

<details>
<summary>验证方式</summary>

[文件测试](tests/project-files.test.ts)、[本机状态测试](tests/local-state.test.ts)与[模板测试](tests/project-templates.test.ts)使用临时目录，不接触真实工程或用户目录。可从仓库根目录执行 `node --import tsx --test packages/projects/tests/*.test.ts`。

</details>
