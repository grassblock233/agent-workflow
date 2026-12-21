---
description: "管理工程目录的清单、单份当前资源、运行镜像、模板、本机状态与目录迁移。"
kind: "package-reference"
---

# @weave/projects

## 概述

工程角色只保存角色配置，端口和上下文复用由节点声明。需求分析工程从文本模板建立实例。模块库返回内置组合的定义副本和独立讨论节点的端口。删除或替换角色时同时核对内部主持人和可邀请角色，按角色 ID 同步迁移模型覆盖与跟随设置。

`@weave/projects` 管理工程目录与本机状态：`.weave/` 清单、每个身份一份的当前资源文件、公开运行镜像、工程模板加载、`recent.json` 与凭据文件，以及围绕这些数据的 `Projects` 生命周期、跨进程工程锁、目录迁移、资源库命令、运行目录合并和缺失依赖检查。运行投影、调度与事务提交由 [Core](../core/README.md) 负责；本包不导入 Core、HTTP 或 Runtime，也不决定运行状态或发布事件。工程目录与迁移规则见[工程与欢迎页](../../docs/guides/projects.md)，单份资源语义见[单份资源与引用](../../docs/backend/resources.md)。

## 目录

- [使用本包](#使用本包)
- [Projects 依赖](#projects-依赖)
- [文件格式与入口](#文件格式与入口)
- [单份资源与模板](#单份资源与模板)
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
| `builtinModules`、`modulePorts` | 内置业务模块的标题、版本、表单与端口，模块公开端口推导 |
| `validate`、`hasClientFixture`、`workspacePolicyChanged`、`log` | 草稿校验、凭据夹具判断、目录变更通知与诊断记录 |
| `leases` | 可注入的 `ProjectLeaseRegistry`；省略时每个 `Projects` 实例创建自己的注册表，两个 Service 仍通过操作系统锁互斥 |

`Projects` 负责创建、打开、更新、复制件处理、目录迁移、单份当前工作流/角色/模块、资源库导入发布与引用替换、运行目录合并、缺失依赖检查，以及公开运行镜像的读写与来源核验。运行快照、轨迹与删除由 Core 的 `Service.projectRunView`、`projectRunTrace` 与 `removeProjectRun` 提供；`Projects.readRunAnywhere` 只返回经清单、工作区、文件与快照标识核验的 `unknown` 快照，由 Core 校验后使用。

## 文件格式与入口

| 模块 | 职责 |
| --- | --- |
| [format.ts](src/format.ts) | `PROJECT_FORMAT`、`RESOURCE_FORMAT`、`RUN_FORMAT`、`LOCAL_FORMAT` 四个格式值 |
| [project-files.ts](src/project-files.ts) | 原子写入、清单与资源/运行镜像解析、目录定位与错误映射 |
| [project-templates.ts](src/project-templates.ts) | 从 `<templates>/projects/*.json` 加载工程模板，解析内联或引用的角色与工作流；模板不带版本或历史快照 |
| [local-state.ts](src/local-state.ts) | 最近工程列表与凭据文件；省略目录时仅保存在内存 |
| [leases.ts](src/leases.ts) | `ProjectLeaseRegistry`：跨进程工程根目录锁、引用计数、编辑会话续约与路径身份核对 |
| [projects.ts](src/projects.ts) | 工程生命周期、目录迁移、资源与资源库、运行目录与缺失依赖 |

工程清单使用 `weave.project/3`，资源文件使用 `weave.resource/3`，运行镜像使用 `weave.run/3`，本机状态使用 `weave.local/1`。资源 ID 由 `safeId` 校验，写入通过临时文件改名完成。资源文件直接保存 `{format, kind, id, name, version, value}`，工程工作流另保存 `createdAt`：同一身份只有一份当前正文，`version` 仅作内部并发校验；旧 `versions` 数组格式、未知格式或文件名与 ID 不符的内容报 `RESOURCE_FORMAT_UNSUPPORTED`，保留原文件而不自动迁移。[单份资源与引用](../../docs/backend/resources.md)规定保存、冲突与引用语义。

## 单份资源与模板

工程模板从 `<templates>/projects/*.json` 以 `weave.project-template/2` 加载，当前模板不携带版本字段，也没有 `projects/legacy/` 历史快照或三路合并。新建工程时把模板引用的角色与工作流复制为独立工程资源，工程清单只保留模板来源 `{id, name}` 用于识别；之后模板内容更新只影响新建工程。工程设置不提供升级预览或应用。

`Projects` 对工程资源执行当前正文替换：保存时核对内部 `version` 与写入前身份，成功后递增版本；读取只返回当前正文，按旧版本号读取或选择旧实现会被拒绝。工程资源的旧版本不保留，删除被引用资源、替换角色、公开端口变化与缺失依赖检查仍按当前引用关系处理。发布工程角色到全局时覆盖或另存为独立身份，其余规则见[@weave/contracts](../contracts/README.md)与 Core 的资源库说明。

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

运行提交后，Core 把公开快照与摘要交给 `Projects.writeRun` 写入 `.weave/runs/<runId>.json`；镜像只包含公开内容，私有恢复材料由 Core 在归档确认后释放。写入失败只记录诊断，不中断运行，由 Core 保留归档所需材料并重试。读取历史时优先使用实时数据库记录，镜像文件补充仅存在于目录中的运行；`readRunAnywhere` 遍历已知工作区并核验外部清单、工作区 ID、文件 ID 与快照中的工作区 ID。

## 开发备注

<details>
<summary>验证方式</summary>

[文件测试](tests/project-files.test.ts)、[本机状态测试](tests/local-state.test.ts)、[模板测试](tests/project-templates.test.ts)、[工程管理测试](tests/projects.test.ts)与[工程锁测试](tests/leases.test.ts)使用临时目录与临时数据库，不依赖 Core、HTTP 或 Runtime。模板测试覆盖当前模板加载、共用引用与非法条目跳过；文件测试覆盖单份资源读写、内部版本核对与旧格式拒绝；工程锁测试用真实子进程覆盖跨进程互斥、符号链接别名、持有者退出、普通子进程不延长锁、锁工具缺失、权限不足、目录替换与假时钟过期。[工作台契约集成测试](../../tests/integration/workbench-contract.test.ts)覆盖拒绝旧版本读取与选择、终态归档与历史只读。可从仓库根目录执行 `node --import tsx --test packages/projects/tests/*.test.ts`。

</details>

## 能力相关本机状态

`LocalState` 除了最近工程与供应商凭据，还提供按名称保存本机设置的读写接口，用于自定义技能根、MCP 服务配置和凭据版本；MCP 凭据沿用 `credentials.json` 并以 `mcp:` 前缀保存，参与统一脱敏。工程工作区的扩展字段（技能禁用、MCP 绑定、MCP 授权和只读例外）通过 Core 的工作区校验保存，目录迁移时绑定和外部授权清除而技能禁用保留。工程角色文件原样保存技能的 `skills`/`mcp` 绑定，由 Agent 定义校验约束字段形状；复制到工程和发布到全局模板保留这两个字段。

软件开发模板只复制一条 `software-development` 工作流。需求分析和任务执行均保存内联副本。编排器未指定成员模板时，引用检查包含默认的 `executor`。
