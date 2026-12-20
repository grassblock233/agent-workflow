---
description: "用 SQLite 保存当前资源正文、运行检查点、持久事件与命令回执。"
kind: "package-reference"
---

# @weave/dao

## 概述

`@weave/dao` 基于 `node:sqlite` 保存当前资源正文、运行快照、恢复位置、顺序事件和幂等回执。资源只保留每个身份的一份当前正文与内部并发版本，不保存历史正文；[Core](../core/README.md) 负责将业务对象映射到这些记录，判断运行是否可以调度，并核对数据库之外的实际效果。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 幂等发布示例

```ts
import { Database } from '@weave/dao';

const db = new Database();
try {
  const body = { title: '笔记' };
  const command = { subject: 'local', command: 'create', target: 'notes', key: 'example-1', body };
  const send = () =>
    db.command(command, () => ({
      reply: db.publish('notes', 'note-1', 0, body),
      owner: 'notes/note-1',
    }));
  const first = send();
  const again = send();
  console.assert(first.version === 1 && again.version === 1);
} finally {
  db.close();
}
```

省略文件名或使用 `:memory:` 创建内存库。传入独立文件路径可跨进程恢复。关闭时调用 `close()`。文件库使用 WAL、FULL 同步、外键约束和 5 秒忙等待。

### 快照与版本

| 入口 | 用途 |
| --- | --- |
| `publish(collection, id, expected, value, deleted?)` | 首次发布传版本 0，后续发布校验当前版本；成功后替换当前正文并递增内部版本。删除写入同身份的墓碑 |
| `resource(collection, id, version?)`、`list(collection)` | 查询当前正文，可带内部版本核对；版本不符返回空。列表仅含未删除资源 |
| `hasRun(id)` | 只检查运行记录是否存在，无需解析快照 |
| `save(write)`、`load(id)` | 保存完整运行快照与恢复位置，返回新版本和事件。读取时返回最新状态 |
| `runs()`、`ready()` | 分别读取摘要和待调度位置。`ready()` 不领取任务 |
| `lookup(category, id)` | 按交互或外部操作标识查所属运行 |
| `events(id, after, through, limit)` | 按序读取 `(after, through]`，默认最多 500 条 |
| `remove(id, expected)` | 校验运行版本与终态，删除运行及其关联事件、待调度位置和索引 |

运行版本约束并发写，事件序号用于补读。两者随 `save` 各增加 1。资源版本独立计数且只服务当前正文的并发校验；删除后不能沿用原 ID 再次发布。

### 事务和通知

`transaction(fn)` 使用 `BEGIN IMMEDIATE`。回调必须同步，返回 Promise 会报 `ASYNC_TRANSACTION`。嵌套调用加入外层事务，无需在每次 `save` 或 `publish` 后单独提交。不要在持锁期间等待用户、请求模型或执行 Git。

`afterCommit(fn)` 在提交成功后通知，事务之外立即执行。`afterRollback(fn)` 仅在事务内登记，回滚时逆序撤销内存变化。提交后的通知失败不能撤销已提交数据。

### 回滚和保存点

`savepoint(fn)` 隔离可单独失败的子操作。局部回滚只撤销这段写入、运行相应撤销回调并丢弃其提交通知。成功仍须等待最外层提交。`receipt()` 可在异步预检前读取已完成命令，`command()` 在写事务内再次核对回执。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>表结构、幂等命令和故障恢复</summary>

### 存储结构

[SQL 定义](src/001.sql)采用七张 STRICT 表。图、实例、工具和交互等逻辑对象由宿主组织成快照，无需逐个映射到独立表。

| 表 | 记录与约束 |
| --- | --- |
| `metadata` | 记录计算载荷摘要使用的随机盐值 |
| `resources` | 以集合与资源 ID 为主键，保存当前 JSON 正文、内部版本与删除标记；同一身份只存在一行 |
| `runs` | 每个运行保留一份当前状态、列表摘要、完整快照、版本和序号 |
| `events` | 以运行和序号为主键，保存事件类型、时间与载荷 |
| `ready` | 每次保存替换该运行的全部待推进位置，按运行和位置去重，带所属版本 |
| `links` | 类别和 ID 唯一定位所属运行，冲突报 `LINK_CONFLICT` |
| `receipts` | 以主体、命令、目标和幂等键定位摘要、回复和可选的所属资源 |

### 命令回执

`command` 要求非空键，长度不超过 256。对象键递归排序，数组保留顺序，正文连同期望版本计算 HMAC-SHA256 摘要。对象字段顺序变化不影响同键重送，数组顺序变化会改变摘要。

同一主体、命令、目标和幂等键已有回执时，载荷相同直接返回已保存的回复，不再调用业务回调或重验旧版本。载荷不同报 `IDEMPOTENCY_CONFLICT`。新命令才校验期望版本，过期报 `VERSION_CONFLICT`。成功回复与业务写入同事务提交。

发布删除标记或移除运行时，匹配 `owner` 的旧回执将回复置空，同键重送报 `TARGET_DELETED`，防止重建。`owner` 按 `集合/标识` 或 `runs/运行标识` 指定。摘要保护不能代替回复脱敏，调用方不能在回复内保存凭据。

### 等待与恢复

一次 `save` 在短事务内校验版本、更新快照和摘要、替换待推进位置、登记关联索引并追加一条事件。恢复先读已提交快照，再检查调用资格和待处理位置。通知仅用于唤醒，不能从通知是否送达推断操作结果。

| 检查点 | 宿主随快照保留的内容 | 中断后处理 |
| --- | --- | --- |
| 启动和图展开 | 图、资源目录、展开版本、模块状态、调用 ID 和继续位置 | 使用原定义并复核当前授权，失效作用域保持只读 |
| 模型返回工具调用 | 响应、调用顺序、批次预算、已完成项和待处理项 | 继续原批次，避免重放已完成工具 |
| 建立待办 | 问题、交互 ID、来源调用、修订号和等待位置 | 浏览器未收到时仍展示同一问题 |
| 正式回答 | 唯一答案与可恢复标记 | 即使通知丢失，仍可恢复原调用。显式暂停时等待继续 |
| 消费回答 | 消费状态、原工具结果和下一位置 | 避免重复消费，旧草稿不能覆盖正式答案 |
| 压缩完成 | 生效上下文、覆盖范围、估算基准和注入进度 | 未完成的分段候选不生效，不重复拼接历史 |
| 审查退回 | 原主持人、审查结果、退回次数和修订位置 | 恢复已登记调用，避免重复扣减额度或重建主持人 |
| 正式交付 | 规格引用、计划、工作树与受审提交标识 | 读取内部版本，Markdown 导出失败可单独处理 |

### 外部效果核对

```mermaid
sequenceDiagram
    participant R as 运行服务
    participant D as SQLite
    participant F as 文件系统
    R->>D: 提交操作意图和原始目标
    R->>F: 在授权范围内写入
    F-->>R: 写入结束
    Note over R,D: 结果落库前进程中断
    R->>D: 恢复时读到意图，缺少终态
    R->>F: 只读核对实际内容
    alt 证据充分
        R->>D: 记录已核实结果和继续位置
    else 证据不足
        R->>D: 保留未知状态和路径占用
    end
```

外部操作分两次提交，先记录意图，执行后保存效果和证据。只有意图时，检查文件实际内容、提交与父提交关系或同一进程的退出凭证。目录同名、旧 PID 或模型声明均不足以证明成功。状态未知时不能直接重跑，取消、终态和子图替换也不能抹去未决效果。

### 外部命令回执

工作区 Git 初始化、首次提交和应用交付通过 `repository-commands` 资源保存意图。命令回执引用资源 ID，候选提交与结果随后发布。重送命令会取回同一 ID，由宿主核对结果及现场。数据库回执本身无法证明外部操作已完成。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Core](../core/README.md)维护检查点兼容性、重启扫描、答复资格、历史补证。[Delivery](../delivery/README.md) 负责受审交付。
- [Agent](../agent-node/README.md)管理实例、调用与批次。[上下文](../context/README.md)维护生效摘要和注入进度。
- [业务模块](../workflow-modules/README.md)区分编排版本、任务工作树与交付证据。[日志包](../log/README.md)独立处理诊断文件。

-----

<a id="model-experience"></a>
## 模型体验

本包不构造提示词、不向模型注册工具，也不直接改变模型请求。恢复后，调用方按实例上下文和已保存的结果继续。查看完整历史不会将历史再次注入模型。

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制

同步 SQLite 会占用 JavaScript 主线程，事务宜短。数据库事务不能回滚文件、进程或 Git 提交，外部写入没有跨系统的恰好一次保证。移除运行仅接受 `completed`、`failed`、`cancelled` 或 `blocked`。宿主还须检查未决清理和未知效果。移除运行不会级联删除独立资源、工作树或用户项目文件。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>存储检查与回归测试</summary>

### 存储检查

空数据库首次使用时应用迁移并设置 `user_version = 2`。其他版本、已有用户表的版本 0 或缺少 `metadata` 的版本 2 会报 `INCOMPATIBLE_DATABASE`；旧版本数据库不被自动迁移，保留原文件并核对路径。完整备份前应停止写入进程，避免只复制仍有 WAL 写入的主文件。SQLite 的 WAL 检查点和应用恢复位置相互独立。

[实现](src/index.ts)和[双连接测试](tests/database.test.ts)覆盖幂等重送、重开、版本冲突、保存点和退役回执。[服务恢复测试](../../tests/integration/service.test.ts)覆盖回答丢通知、文件写入中断、撤权与补证。

```sh
node --import tsx --test packages/dao/tests/*.ts tests/integration/service.test.ts
```

</details>
