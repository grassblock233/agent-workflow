---
description: "校验工具定义和调用参数，管理授权、执行批次、等待与结果预算。"
kind: "package-reference"
---

# @weave/tool

## 概述

工具执行器接收一组完整调用，逐项校验、审批、执行或等待，最后按调用 ID 交回结果。[Agent](../agent-node/README.md) 用它处理一条助手响应，[工作流](../workflow/README.md) 的独立工具节点用它执行一次指定操作。注册工具不会启动进程、写文件或询问用户。

本包提供交互状态机和可保存的批次数据。文件系统、角色、持久化与调度由调用方注入。注册表可以在没有 HTTP 服务、模型连接和数据库的进程中使用。

## 目录

- [绑定和执行](#绑定和执行)
- [授权与并发](#授权与并发)
- [保存与恢复](#保存与恢复)
- [用户交互契约](#用户交互契约)
- [结果容量](#结果容量)
- [开发与验证](#开发与验证)

## 绑定和执行

```ts
import { Registry, define, schema, ok, batch, dispatch } from '@weave/tool';

const read = define('read', '查询当前标题', schema({}), () => ok({ title: '笔记' }));
const tools = new Registry([read]).bind(['read']);
const step = batch(tools, [{ id: 'a', name: 'read', arguments: {} }]);
if ((await dispatch(step, tools)) === 'completed') {
  console.log(step.entries[0].modelContent); // {"title":"笔记"}
}
```

`define` 默认创建独占工具。`schema(properties, required)` 默认要求全部字段并禁止额外属性，可传入必填字段名数组。注册时 Ajv 编译参数 Schema，名称只能由英文字母、数字、下划线和连字符组成，同一注册表内不得重复。

`bind(required, optional)` 返回只含所选工具的新注册表，必需工具缺失时报 `MISSING_TOOL`，可选工具缺失时跳过。`definitions()` 只提供名称、描述和参数声明。绑定复用工具对象，两个运行若要隔离业务状态，应分别创建捕获各自依赖的工厂实例。

### 注入工具

| 工厂或来源 | 注入的资源 | 作用范围 |
| --- | --- | --- |
| [createFileTools](../tool-file/README.md) | 工作目录、文件写入开关、写入协调器 | 文本读写和搜索 |
| [createShellTools](../tool-shell/README.md) | 解释器、输出过滤器、可选的实例所有者 | 本机进程及其退出通知 |
| [askUser](../tool-ask-user/README.md) | 问题数量与选项限制 | 一组业务问题 |
| [agentManagement / agentTeam](../tool-agent-manage/README.md) | 成员列表、模板范围、生命周期回调；成员分派与收集 | 当前模块的角色或当前管理作用域的成员 |
| [工作流模块](../workflow-modules/README.md) | 当前议题、参与者或任务草稿 | 点名、创建任务、提交计划等业务操作 |

`ToolContext` 提供原始调用 ID、操作键、取消信号、工作目录、进度回调和外部效果登记接口。工具自行检查所属模块的业务状态。例如 `create_task` 修改当前计划草稿，只有正式提交及校验成功后才产生可供下游使用的计划。

使用 `implement(definition, execute, options)` 可将同一份纯声明绑定到执行函数，并让目录直接读取声明。工具可通过 `Tool.guidance` 提供宿主侧提示词指导。共享指导的工具引用同一个指导对象。绑定后的 `Registry.guidance()` 返回当前集合内的指导，`definitions()` 只返回模型工具声明。注册同 ID 的不同指导对象会报 `GUIDANCE_CONFLICT`。

工具可用 `invalidArguments` 为 Schema 拒绝的已解析实参返回领域错误。未提供领域错误时沿用 `INVALID_ARGUMENTS`，模型声明仍使用同一 Schema。

## 授权与并发

可见工具、有效参数和本次授权分别检查。执行器依次处理工具可用性、参数 Schema、`validate`、策略及 `authorize`，再由 `preflight` 计算操作目标。工具不存在、参数错误和权限不足分别返回 `TOOL_UNAVAILABLE`、`INVALID_ARGUMENTS` 和 `FORBIDDEN`。

宿主的 `policy(call)` 优先于工具默认策略，两者都未指定时使用 `allow`。工具显式声明的 `deny` 仍然有效。`ask` 在执行前等待授权，有预检目标时可以用 `approval(target)` 构造专用提示，其余情况使用通用提示。用户拒绝得到 `DENIED`。策略和目标由宿主确定，模型不能通过调用参数自行切换权限。

| 工具 | 新工作区常规策略 | 同一批次内的派发方式 |
| --- | --- | --- |
| `read_file`、`glob`、`grep` | 允许，仍检查目录范围 | 并行 |
| `write_file`、`apply_patch` | 允许，仍检查可写权限 | 独占 |
| `shell` | 逐条审批 | 独占 |
| `shell_stop` | 允许，仍核对进程归属 | 独占 |
| `ask_user` | 允许发起业务提问 | 独占 |

[Runtime](../runtime/README.md) 核对当前工作区和运行权限。目录限制只适用于文件工具，允许 Shell 就可能访问这些目录之外的资源。Agent 自带的 `finish_task({})` 必须是该响应唯一的工具调用，混用时只有这一项报错。独立工具节点不能调用它。

### 从五次调用看分组

`batch` 复制调用参数，要求每个 ID 非空且唯一，并为每项记录操作键、分组号和展示器版本。连续的并行项属于同一组，独占项各自成组。每组按并发数分段执行，默认每段最多 8 项。独占约束限于此批次，跨实例写入另由共享资源的持有方协调。

```mermaid
flowchart LR
    A[读 A] --> W{写 C 需要审批}
    B[读 B] --> W
    W -->|允许| C[写 C 并保存结果]
    W -->|拒绝| X[登记 DENIED]
    C --> D[读 D、读 E]
    X --> D
    D --> R[按调用 ID 回填]
```

即使 B 先完成，结果仍归入 B。等待 C 时不启动 D 和 E，恢复后也不重读 A、B。普通错误保留在所属调用并允许后组继续，`completed` 只表示整批已结算。Agent 在收齐整批结果之后才构建下一次请求。

## 保存与恢复

批次条目的 `durationMs` 记录各次执行及恢复结算的累计毫秒数，不含挂起等待的间隔。旧记录可以没有该字段。

宿主保存 `Batch`，恢复时向 `dispatch` 重新传入注册表和宿主回调。已完成项不重放。暂停在下一段派发前生效，余项保留。取消通过 `AbortSignal` 通知在途工具，等待当前段返回并保留已知结果。执行器不会自动重试错误调用。

| 等待来源 | `wait.kind` 与 `next` | 宿主 `settle` 返回值 |
| --- | --- | --- |
| 执行前审批 | `interaction / authorize` | `{ approved: boolean }`，批准后才执行原调用 |
| 业务回答 | `interaction / settle` | 由正式答案构造的 `ok` 或 `fail` |
| 主持人点名 | `childInvocation / settle` | 子调用的终态结果，不再次点名 |
| 外部效果未知 | `reconciliation / settle` | 宿主根据证据核实的原操作结果 |

没有结论时返回 `undefined`，执行器保留等待。恢复审批先重新检查原参数、当前权限与目标，目标字符串变化返回 `TARGET_CHANGED`。即使期间策略切换为自动允许，原审批仍需明确答复。其他三种等待只结算结果，不再调用 `execute`。

### 外部效果与异常

写入或启动进程前，工具调用一次 `ctx.intent(operation)`，由同步的 `host.save` 保存意图和批次位置。宿主若未实现持久化回调，独立执行只有内存状态。保存失败会抛出 `CHECKPOINT_FAILED`，不能将其当作普通工具错误继续。

- 登记意图前抛出的执行异常返回 `TOOL_EXCEPTION`。工具能确定影响范围时可直接返回 `fail(code, details)`，保留每条路径的事实。
- 登记意图后抛错，或重启时只有意图没有终态，进入核对。若写 A 的结果未知，后组读 B 保留原参数，等待宿主确认 A 的实际效果。确认部分成功后可用错误结果结算 A，再继续 B。
- `ctx.afterSave` 注册资源释放回调。结果未保存或仍需核对时，回调收到 `true`，文件协调器据此保留占用。宿主负责恢复占用、核对证据和终止无法结算的操作。

## 用户交互契约

[交互模块](src/interaction.ts) 以 `interaction(source, prompt, id?)` 创建请求，初始修订号为 1。宿主可传入已有的等待 ID。每个问题和选项都获得独立标识，同名选项也能区分。请求没有内置倒计时。

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Pending: 保存草稿
    Pending --> Answered: 正式提交
    Answered --> Consumed: 原调用消费
    Pending --> Cancelled: 取消
    Pending --> Invalidated: 替换版本
    Answered --> Invalidated: 取消或替换版本
```

`submit(item, revision, answer, true)` 写入草稿，正式提交省略最后一个参数。成功写入会增加修订号，旧版本或非 `Pending` 请求抛出 `INTERACTION_CONFLICT`。无效回答不推进状态。正式提交清除草稿并保留答案，`consume` 仅接受 `Answered`，返回与 `labels` 相同的可读选项和文字。失效操作 `invalidate(item, cancel)` 保留已经提交的答案，撤销其消费资格。

业务问答、工具授权、额度调整、模型中断恢复、计划确认、导出冲突和外部效果核对共用状态机，各入口另有回答约束。批准计划不授权命令，提交核对依据也不会重做外部操作。子调用等待由模块结算，不创建用户待办。

服务负责核对来源及版本，配合[存储层](../dao/README.md)保存问题与等待位置、正式回答与恢复资格、消费标记与继续位置。提交后重启可消费原答案，暂停期间的回答仍受调度限制。多窗口竞争由修订号和服务命令幂等机制处理。

## 结果容量

`entry.result` 保留原始数据或错误明细及单项候选文本，`entry.modelContent` 才是整批定稿后的模型输入。前端可用获准展示的原始结果构建报告，Agent 无需把所有原始数据复制进历史。

`batch` 的默认软上限为每次助手响应 100,000 个 Unicode 码点。并行完成顺序、跨组等待和重启不改变这份额度。独立工具节点传 `null` 关闭整批限制，各工具自己的输出上限仍然有效。整份模型请求的 Token 预算由[上下文](../context/README.md)另行计算。

### 分配算例

`presenter.measure(result)` 给出必要长度，未提供展示器时全文必要。设总额为 C，必要长度为 r，候选长度为 p。先从 C 扣除所有必要长度，剩余额度 R 最低为 0。按原调用顺序给每项最多 `min(p, r + R)` 个码点，只有实际超出 r 的部分从 R 扣除。若一整行放不下，未使用的额度留给后续项。

假设 C 为 10,000，包含续读位置和省略提示的长度如下。

| 次序 | 必要 | 候选 | 定稿 |
| --- | ---: | ---: | ---: |
| 读 A | 100 | 8,000 | 8,000 |
| 读 B | 100 | 6,000 | 500 |
| 用户回答 | 1,400 | 1,400 | 1,400 |
| 写入错误 | 100 | 100 | 100 |

若回答增至 11,000，必要长度合计 11,300。两次读取仅保留必要提示，回答与错误仍完整回填。超出字符软上限时不丢弃调用，也不把容量问题记成工具失败。

展示器只能从已有结果生成节选。`render` 超额或把非空候选缩成空串会触发 `INVALID_PRESENTATION`。未完成批次在定稿时发现展示器版本不一致会抛出 `PRESENTER_INCOMPATIBLE`。续取内容使用文件工具自己的位置或游标，无通用结果缓存。

## 开发与验证

[执行器入口](src/index.ts) 定义注册、派发、检查点和展示器。[独立测试](tests/executor.test.ts) 验证并发结果排序、审批撤权、子调用结算、异常核对、草稿冲突和预算。在仓库根目录执行 `node --import tsx --test packages/tool/tests/executor.test.ts`。
