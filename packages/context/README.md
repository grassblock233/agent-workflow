---
description: "管理单个实例的输入预算、消息切分、历史总结和超窗恢复。"
kind: "package-reference"
---

# @weave/context

## 概述

历史压缩后仍超限时，`CONTEXT_CAPACITY` 包含原请求的估算用量和可用输入预算。当前任务保留原文。

`@weave/context` 为每个 Agent 实例保存持续演进的工作上下文。它估算下一次输入，必要时用同一模型总结较早的完整步骤。完整请求与工具记录由[调用方](../agent-node/README.md)另存，摘要只改变后续模型输入。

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

### 生命周期

1. `memory(system, environment)` 创建独立的 `Memory`。调用 `task(m, text)` 设置当前任务。切换任务时，上次任务随已完成调用进入普通历史。
2. `inject(m, {id, source, text})` 按事件 ID 去重。模型消息使用 `source` 与 `text`，实际交付的事件随 `step.injections` 返回。`prepare(m, client, {tools, output, policy})` 取出本次待交付事件副本，组装消息并返回估算值及可选压缩记录。
3. 保存请求检查点后调用模型。若响应含工具，等收齐全部结果再调用 `accept(m, request, model, id, reply, results)`。只消费这次请求实际携带的事件，保留等待期间新到达的通知。

### 预算算例

```ts
import { budget, estimate } from '@weave/context';
import { deepseek, message } from '@weave/llm-api';

const model = deepseek('example', 128000, 65536);
const limits = budget(model, model.maxOutput);
const measured = estimate(model, [message('检查标题')], [], model.maxOutput, {});
console.log(limits, measured.basis);
```

这个例子只做本地计算，使用自定义容量。模型窗口 `M` 为 128,000，默认有效窗口 `W = floor(M × 0.9)`。可用输入预算 `B = floor(min(W − O, I) − S)`，其中 `O` 是本次输出预留，`I` 为可选的独立输入上限，未设置时按无限大计算。安全余量 `S` 默认是有效窗口的 5%。

官方 `deepseek-flash` 默认窗口为 1,048,576，有效窗口为 943,718。预留 393,216 输出并扣除安全余量后，可用输入为 503,316，预计输入达到 452,985 时触发 90% 压力阈值。角色降低输出预留可为历史消息留出更多空间。

| 算例模型，无独立输入上限 | 模型输出预留 | 自定义预留 |
| --- | ---: | ---: |
| 有效窗口 `W` | 115,200 | 115,200 |
| 输出预留 `O` | 65,536 | 8,000 |
| 安全余量 `S` | 5,760 | 5,760 |
| 可用输入 `B` | 43,904 | 101,440 |
| 达到 90% 压力的最小整数输入 | 39,514 | 91,296 |
| 近期原文参考量 | 10,976 | 25,360 |

`estimate` 的 `value` 是预计输入 `E`。`occupancy = E / W` 表示窗口占用，`pressure = E / B` 决定压缩。右列中输入 91,295 时不触发，91,296 时窗口占用约 79.25%，压缩压力已达 90%。用未舍入值比较。供应商实际用量另由[日志包](../log/README.md)汇总。

### 策略

| `Policy` 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `contextWindowLimit` | 模型窗口的 90% 向下取整 | 正安全整数，不超过模型窗口 |
| `safety` | 有效窗口的 5% | 非负的 Token 余量 |
| `triggerRatio` | 0.9 | 预计输入达到这个预算比例时尝试压缩 |
| `recentContextRatio` | 0.25 | 从最新步骤向前保留连续原文的参考比例 |
| `minRecentSteps` | 2 | 通常优先保留的完整组数，允许为 0 |
| `targetRatio` | 0.5 | 约束摘要目标篇幅，未强制要求整份业务输入降到 50% |
| `additionalInstructions` | 空 | 补充总结关注点，如保留未验证的验收条件 |

三个比例均在 `(0, 1]` 内。输出预留须为正安全整数且不超过模型上限。策略非法报 `INVALID_CONTEXT_POLICY`，剩余输入预算非正报 `NO_INPUT_BUDGET`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>估算、切分、分段总结与恢复</summary>

### 估算下一次输入

`local` 将文本按 Unicode 码点计数，消息增加 32 个码点，每个内容块增加 16 个码点。文本和公开摘要取正文，其他块及工具声明按序列化长度计算。总数除以 4 后向上取整。原始文件和命令输出只在实际成为模型可见内容时计入。

`accept` 记录本次业务请求的本地估值、实际输入、来源和请求 ID。来源一致且基准可用时，`basis: 'usage-delta'` 对应 `E = 上次实际输入 + 本次本地估值 − 上次本地估值`。总结请求不更新基准。

例如上次实际输入 60,000，新增回填 12,000，移除前文 40,000，增加摘要 3,000，本次估值为 35,000。基准缺失、来源不符、结果非有限或非正时，切回 `local-full`。例如 `6000 − 8000 + 500 = −1500` 表示差量失效，不能用零表示输入量。

### 切分与复算

```mermaid
flowchart TD
    A[组装当前输入和工具声明] --> B{达到阈值或强制压缩}
    B -->|否| C[返回原输入]
    B -->|是| D[选择连续前文]
    D --> E[以同一模型逐段总结]
    E -->|成功| F[重组候选输入并复算]
    F -->|缩小且符合预算| G[替换前文并提升版本]
    F -->|仍过大或无收益| H{可扩大范围吗}
    H -->|是| D
    H -->|否| I[检查能否安全降级]
    E -->|失败| I
    I -->|允许| C
    I -->|不可继续| J[报告容量不足]
```

`verify` 逐个检查助手的调用 ID 和工具结果。空 ID 或重复调用报 `INVALID_CALL_ID`，结果错配报 `MISMATCHED_TOOL_RESULT`，未收齐就进入下一消息或结束报 `UNFINISHED_STEP`。例如调用 A、B 对应结果 A、A，数量相同也会拒绝。

连续且具有相同非空 `linked` 的组一起移动。切点从最近完整组向前扩展。若按新到旧分别为 8,000、10,000、4,000、6,000，近期参考量 25,360，则保留前三组，不跳过第四组寻找更小的旧记录。强制压缩或超预算且没有可切前文时，可缩减保留范围。

总结材料按时间顺序标注角色，排除 `provider-data`。相邻完整组装入同一请求，装不下时用上一段摘要加下一段材料继续。每段目标为材料码点数除以 80 向上取整，先限制在 1,024 到 8,192，再受预留 1 Token 时的输入预算和 `targetRatio` 约束。约 320,000 码点的材料，容量足够时目标为 4,000 Token。首轮输出上限还受目标的两倍、模型上限和可用空间限制。

候选包含基础信息、摘要、保留原文、当前任务、待注入信息与本次工具定义。只有本地估值和最终估值均严格缩小，且最终估值不超过输入预算才切换。成功后 `version` 增加，`degraded` 清零。`compression.covered` 记录被替换的组 ID，`messageCount` 统计这些组实际包含的消息条数，`before` 和 `after` 分别为压缩前后的输入估值。宿主须将切换后的上下文与请求位置一起持久化。

### 总结和异常

| 情况 | 处理 |
| --- | --- |
| 总结截断 | 整次压缩共用一次精简重试，缩短要求和生成上限 |
| 候选未缩小或仍超预算 | 在合法切点上最多扩大两次范围，不拆开关联组 |
| 单组无法装入总结请求 | `SUMMARY_STEP_TOO_LARGE` |
| 非完整回复、空摘要或含工具调用 | `SUMMARY_FAILED`，不发布部分结果 |
| 无合法切点或没有收益 | 保留原版，记录 `NO_LEGAL_CUT` 或 `NO_COMPRESSION_GAIN` |
| 用户取消 | 停止处理，不降级发送原输入 |

普通压缩失败且原输入安全时允许两次带警告的降级，计数在成功压缩后重置。以预算 101,440 为例，原输入 94,000 可尝试降级，106,000 不可直接发送。强制压缩、原输入超限或降级次数已耗尽时抛出 `CONTEXT_CAPACITY`，附具体原因。

### 供应商明确拒绝超窗请求

[Agent 循环](../agent-node/README.md)在明确超窗后传入 `force: true`，即使低于阈值也尝试压缩。强制压缩失败不能降级，若压缩后新请求仍超窗，等待用户决定是否调整额度。网络重试、模型总结和新业务请求分别记录。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [模型客户端](../llm-api/README.md)负责声明与协议续传，`sourceOf` 确定基准来源。
- [工具执行器](../tool/README.md)以码点限制整份响应的可见结果。本包再计算实际回填文本的 Token 估值。
- [存储包](../dao/README.md)保存宿主快照。若分段总结中断，恢复最近生效的上下文，不拼接尚未接纳的候选。

-----

<a id="model-experience"></a>
## 模型体验

同一角色再次被点名时能看到原有工作上下文。新实例没有前一实例的历史。切换议题不会自动触发总结，等待回答、后台进程退出和调用结束也不会单独触发总结。

系统提示与环境各保留一份。`prepare` 接收可选的 `system` 文本，在本次请求和压缩复算中替换首条系统消息。可选的 `environment` 在基底消息后、历史与任务之前添加本次环境材料。实例基底消息保持原样。一次性事件以带来源的用户消息注入，不能升级为系统指令。总结使用独立请求，历史工具只作为文本材料。例如补丁被拒绝时，摘要可写“已定位问题，写入未获批准”，不能改变原操作状态。正式回答、验收与业务提交始终以原始记录为准。

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制

本地估值不能保证供应商接受请求。独立使用时调用方负责完整历史、持久化和访问边界。重复压缩可能损失细节，之前的摘要会作为普通历史参与后续总结。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>实现入口与边界用例</summary>

[源码](src/index.ts)中的 `prepare` 和 `accept` 分别负责准备与接纳。用 `summary(request, trace)` 回调可记录每个分段的范围、尝试次数和上限。[测试](tests/context.test.ts)覆盖估算、ID 配对、注入和失败恢复。

```sh
node --import tsx --test packages/context/tests/*.ts
```

</details>
