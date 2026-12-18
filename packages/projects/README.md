---
description: "管理工程目录的清单、版本化资源、运行镜像、模板、本机状态与目录迁移。"
kind: "package-reference"
---

# @weave/projects

## 概述

`@weave/projects` 管理工程目录与本机状态：`.weave/` 清单、版本化资源文件、运行镜像、工程模板加载、`recent.json` 与凭据文件，以及围绕这些数据的 `Projects` 生命周期、跨进程工程锁、目录迁移、资源库命令、运行目录合并和缺失依赖检查。运行投影、调度与事务提交由 [Core](../core/README.md) 负责；本包不导入 Core、HTTP 或 Runtime，也不决定运行状态或发布事件。工程目录与迁移规则见[工程与欢迎页](../../docs/guides/projects.md)。

## 目录

- [使用本包](#使用本包)
- [Projects 依赖](#projects-依赖)
- [文件格式与入口](#文件格式与入口)
- [模板升级](#模板升级)
- [跨进程工程锁](#跨进程工程锁)
- [本机状态与运行镜像](#本机状态与运行镜像)
- [开发备注](#开发备注)

## 使用本包

```ts
import { PROJECT_FORMAT, LocalState, Projects } from '@weave/projects';
import { Database } from '@weave/dao';
import type { Workspace } from '@weave/contracts';

const db = new Database();
const local = new LocalState();
const projects = new Projects({
  db,
  store: {
    workspace: (id) => {
      const row = db.resource<Workspace>('workspaces', id);
      return row && !row.deleted ? row : undefined;
    },
    catalog: () => ({ workspaces: [], providers: [], models: [], 'agent-templates': [], workflows: [] }),
    publishWorkspace: (value, id, expected) => db.publish('workspaces', id, expected, value),
    publishAgentTemplate: (value, id, expected) => db.publish('agent-templates', id, expected, value),
    credentialAvailable: () => true,
  },
  local,
  defaultGrants: { read_file: 'allow' },
  builtins: ['read_file'],
  form: () => [],
  builtinModules: () => ({}),
  modulePorts: () => undefined,
  hasClientFixture: () => true,
  validate: () => {},
  workspacePolicyChanged: () => {},
});
console.log(PROJECT_FORMAT, projects.templatesSummary().length);
```

包入口 [index.ts](src/index.ts) 导出格式常量、文件读写、模板加载、`LocalState` 与 `Projects`。跨包使用时只从 `@weave/projects` 导入。

## Projects 依赖

`Projects` 通过构造参数接收窄接口，不持有整个 Service、Library 或处理器注册表：

| 注入项 | 用途 |
| --- | --- |
| `db` | 只使用 DAO 的 `resource`、`list`、`publish`、`runs` 操作 |
| `store` | 读取当前工作区与目录、发布工作区与全局角色模板、判断凭据是否可用 |
| `defaultGrants`、`builtins` | 新建或重新绑定工作区时的默认授权，以及角色工具名校验 |
| `form` | 工程工作流的运行表单，由 Core 复用当前处理器与扩展解析 |
| `builtinModules`、`modulePorts` | 内置业务模块的标题、版本、表单与端口，模块公开端口推导 |
| `validate`、`hasClientFixture`、`workspacePolicyChanged`、`log` | 草稿校验、凭据夹具判断、目录变更通知与诊断记录 |
| `leases` | 可注入的 `ProjectLeaseRegistry`；省略时每个 `Projects` 实例创建自己的注册表，两个 Service 仍通过操作系统锁互斥 |

`Projects` 负责创建、打开、更新、复制件处理、目录迁移、版本化工作流/角色/模块、资源库导入发布与引用替换、运行目录合并、缺失依赖检查，以及运行镜像的读写与来源核验。运行快照、轨迹与删除由 Core 的 `Service.projectRunView`、`projectRunTrace` 与 `removeProjectRun` 提供；`Projects.readRunAnywhere` 只返回经清单、工作区、文件与快照标识核验的 `unknown` 快照，由 Core 校验后使用。

## 文件格式与入口

| 模块 | 职责 |
| --- | --- |
| [format.ts](src/format.ts) | `PROJECT_FORMAT`、`RESOURCE_FORMAT`、`RUN_FORMAT`、`LOCAL_FORMAT` 四个格式值 |
| [project-files.ts](src/project-files.ts) | 原子写入、清单与资源/运行镜像解析、目录定位与错误映射 |
| [project-templates.ts](src/project-templates.ts) | 从 `<templates>/projects/*.json` 加载工程模板，解析内联或引用的角色与工作流，并按版本读取 `projects/legacy/<version>/` 旧快照 |
| [template-upgrade.ts](src/template-upgrade.ts) | 工程副本、当前模板与旧模板快照的三路字段比较、可升级/自定义分类与合并计划 |
| [local-state.ts](src/local-state.ts) | 最近工程列表与凭据文件；省略目录时仅保存在内存 |
| [leases.ts](src/leases.ts) | `ProjectLeaseRegistry`：跨进程工程根目录锁、引用计数、编辑会话续约与路径身份核对 |
| [projects.ts](src/projects.ts) | 工程生命周期、目录迁移、资源与资源库、运行目录与缺失依赖 |

工程清单使用 `weave.project/1`，版本化资源使用 `weave.resource/1`，运行镜像使用 `weave.run/1`，本机状态使用 `weave.local/1`。资源 ID 由 `safeId` 校验，写入通过临时文件改名完成。读取不完整的资源或运行文件时跳过该文件，其余条目仍可访问。常规保存的版本化工作流只保留最新版本，模板升级写出的工作流新版本保留升级前版本；角色与模块保留全部历史。

## 模板升级

当前仓库工程模板中，`requirement-analysis`、`group-chat`、`software-development` 与 `agent-execution` 的版本为 `2`；`blank` 没有角色或工作流引用变化，保持 `1`。模板引用的角色提示词在批次 C、D、E 中更新，工程副本不会自动变化，因此提供只读预览与按字段升级。

旧版本模板自包含快照位于 `<templates>/projects/legacy/<version>/`（当前为 `1`），包含 `projects/`、`agents/` 与 `workflows/`，由 `ProjectTemplates.legacy(id, version)` 读取；运行时不依赖 git 或外部网络。快照放在 `projects/` 下而不是独立的 `templates/legacy/`，是为了同时落在桌面打包的模板资源允许清单内。

`Projects.templateUpgradePreview(projectId)` 比较清单模板版本、当前模板、工程资源最新版本与旧模板快照，对模板声明的同名角色/工作流逐字段做三路合并：

| 条件 | 分类 | 升级行为 |
| --- | --- | --- |
| 工程字段等于当前模板 | `current` | 不改写 |
| 工程字段等于旧模板值（且当前模板与旧模板不同） | `upgradeable` | 写入当前模板值 |
| 工程字段与当前模板、旧模板值都不同，或缺少旧模板快照/旧模板未声明该资源 | `custom` | 原样保留，不覆盖 |
| 当前模板与旧模板相同、工程字段不同 | `custom` | 原样保留 |

资源状态取字段结果的汇总：有可升级字段为 `upgradeable`，只有自定义字段为 `custom`，否则 `current`。缺失的模板资源（工程已删除）与额外工程资源（模板未声明）只记入 `skipped`，不作为新增或删除目标。预览返回 `fromVersion`、`toVersion`、`outdated`、`state`（`no-template`、`template-missing`、`current`、`upgrade-available`、`unavailable`）、`legacyAvailable`、`canApply`、每个资源的字段差异和 `summary`；已是最新时返回空资源列表。缺少旧模板快照且内容与当前模板不同时，状态为 `unavailable`，差异全部按自定义保留，避免把无法确认来源的内容当成纯旧模板覆盖。

`Projects.applyTemplateUpgrade(projectId, { expectedVersion? })` 在工程写锁内重新计算同一合并计划：只为有可升级字段的同名资源追加新版本（agent 保留全部历史；workflow 升级保留升级前版本），更新 `.weave/project.json` 的 `template.version`、`template.name` 与 `updatedAt`，并保留自定义字段、额外资源与缺失角色。`expectedVersion` 与清单当前模板版本不一致时抛出 `VERSION_CONFLICT`；清单没有模板或无法安全升级返回 `TEMPLATE_UPGRADE_UNAVAILABLE`；当前模板目录中找不到模板引用返回 `TEMPLATE_NOT_FOUND`。写入失败时按已写文件的原始内容回滚；已是目标版本或没有可应用内容时返回 `noop: true`，不写资源版本和清单。新工程创建时直接使用当前 v2 模板内容。

## 跨进程工程锁

`ProjectLeaseRegistry` 让 Web 服务与桌面 Host 共用同一把工程锁。Linux 上对工程根目录打开文件描述符，由继承该描述符的 util-linux `flock -n` 辅助进程取得非阻塞排他锁；辅助进程退出后锁仍由父进程保留的打开文件描述关联，最后一个引用结束并排空写入后关闭描述符，持有者退出则由内核自动释放。普通工具子进程不继承该描述符，不会延长锁寿命。同一进程按目录设备号与 inode 去重，`realpath` 用于展示与路径复核；锁住根目录可覆盖创建 `.weave/` 之前的阶段，移动或替换 `.weave/` 不丢锁。不使用标记文件或 PID 比较。

主要操作：

| 操作 | 语义 |
| --- | --- |
| `acquire(path, owner, options?)` | 校验真实目录、取得或复用根目录锁、再次核对路径与清单并登记引用，返回不可猜测的会话句柄；`projectId` 可要求核对清单身份，`ttlMs` 设置编辑会话有效期，`dedupe` 复用同一持有者的现有引用 |
| `retain(handle, reason, options?)` | 为编辑会话、运行、写入、恢复或迁移登记独立引用并返回新句柄 |
| `renew(handle, ttlMs?)` | 续约带有效期的引用 |
| `assertWritable(projectId)`、`withWrite(projectId, fn)` | 写入前核对持有者、真实路径、锁描述符和工程清单身份；记录同步写入并在引用结束后等待排空 |
| `release(handle)` | 释放一个引用；重复释放无副作用，最后一个引用结束后关闭描述符 |
| `bind`、`transferProject` | 新建或另存为后绑定新工程身份；目录迁移成功后把源锁上的引用转移到目标根目录锁 |
| `sweep`、`close` | 回收过期引用、关闭全部描述符；默认每 5 秒自动清扫，测试可注入时钟并关闭定时器 |

锁竞争返回 `PROJECT_BUSY`（HTTP 409）。目录权限不足返回 `PROJECT_LOCK_PERMISSION`，锁工具不可用或无法确认互斥能力返回 `PROJECT_LOCK_UNAVAILABLE`，目录在持锁期间被替换或失效返回 `PROJECT_PATH_CHANGED`，清单身份不符返回 `PROJECT_IDENTITY_MISMATCH`，没有当前进程的写入引用返回 `PROJECT_LEASE_MISSING`。环境没有 `flock` 时拒绝写入，不降级为无锁。非 Linux 平台只保留进程内去重，用于 Web 原有能力；跨端硬性验收针对 Linux。

`Projects` 在创建、打开、另存为时先取得目标根目录锁并重读清单，再执行可能写入的初始化；最近列表只做只读探测，不占锁。带页面会话标识的打开结果附带 `leaseId`，关闭路由携带该句柄只释放对应编辑引用，旧调用方未提供句柄时不会批量释放未知持有者。所有资源写入、运行镜像、目录迁移、交付应用和后台文档导出都经过同一锁检查；运行引用持续到终态、检查点和镜像写入完成，等待审批、暂停或仍有未核对外部操作时保留。恢复按工程先取得恢复引用，被占用、路径失效或清单不匹配的工程进入 `Service.recoveryPending()` 待处理列表。

## 本机状态与运行镜像

`LocalState` 的目录包含 `recent.json` 与权限为 `0600` 的 `credentials.json`。最近列表只引用工程 ID 与路径；读取时以对应目录的工程清单核验 ID，缺失或 ID 不同的目录显示为不存在。删除最近记录只更新本机列表，不删除工程目录。凭据与工程文件分开保存，不进入 `.weave/`、模板或运行镜像。

运行提交后，Core 把对应检查点的快照与摘要交给 `Projects.writeRun` 写入 `.weave/runs/<runId>.json`；写入失败只记录诊断，不中断运行。读取历史时优先使用实时数据库记录，镜像文件补充仅存在于目录中的运行；`readRunAnywhere` 遍历已知工作区并核验外部清单、工作区 ID、文件 ID 与快照中的工作区 ID。

## 开发备注

<details>
<summary>验证方式</summary>

[文件测试](tests/project-files.test.ts)、[本机状态测试](tests/local-state.test.ts)、[模板测试](tests/project-templates.test.ts)、[工程管理测试](tests/projects.test.ts)与[工程锁测试](tests/leases.test.ts)使用临时目录与临时数据库，不依赖 Core、HTTP 或 Runtime。模板测试覆盖 `projects/legacy/<version>/` 旧快照加载；工程锁测试用真实子进程覆盖跨进程互斥、符号链接别名、持有者退出、普通子进程不延长锁、锁工具缺失、权限不足、目录替换与假时钟过期。[模板升级集成测试](../../tests/integration/template-upgrade.test.ts)覆盖 v2 新工程、旧 v1 工程的三路预览与应用、自定义提示词/工作流布局保留、缺失/额外资源、旧快照缺失、版本冲突与幂等。可从仓库根目录执行 `node --import tsx --test packages/projects/tests/*.test.ts`。

</details>

## 能力相关本机状态

`LocalState` 除了最近工程与供应商凭据，还提供按名称保存本机设置的读写接口，用于自定义技能根、MCP 服务配置和凭据版本；MCP 凭据沿用 `credentials.json` 并以 `mcp:` 前缀保存，参与统一脱敏。工程工作区的扩展字段（技能禁用、MCP 绑定、MCP 授权和只读例外）通过 Core 的工作区校验保存，目录迁移时绑定和外部授权清除而技能禁用保留。工程角色文件原样保存技能的 `skills`/`mcp` 绑定，由 Agent 定义校验约束字段形状；复制到工程和发布到全局模板保留这两个字段。
