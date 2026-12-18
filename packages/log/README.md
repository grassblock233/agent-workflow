---
description: "区分运行轨迹与诊断日志，处理敏感字段、流式脱敏和文件轮转。"
kind: "package-reference"
---

# @weave/log

## 概述

`@weave/log` 提供敏感值过滤、请求用量汇总和本机诊断文件轮转。业务历史与可重放事件由[运行存储](../dao/README.md)保存，诊断文件清理不会改变恢复位置。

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

### 按请求使用

```ts
import { redactor, usage } from '@weave/log';

const filter = redactor(['demo-value']);
const preview = filter.stream();
const safe = preview.write('demo-') + preview.write('value\n') + preview.end();
const totals = usage([{ usage: { input: 120, output: 24 } }, {}]);
console.log(safe, totals);
```

`safe` 只有替换标记和换行。第一条请求缺少缓存统计，第二条缺少全部用量。汇总结果中输入为 120、输出为 24、已知缓存累计为 0，`incomplete` 和 `cacheUnknown` 均为真。只有缺失标志为假时，零值才可解释为实际零消耗。

### 数据边界

| 方法 | 用途 |
| --- | --- |
| `redactor(known).text(input)` | 替换已知非空敏感值，以及可识别的认证头、Cookie、密钥等文本 |
| `clean(obj)` | 递归过滤 JSON 值，遮蔽密码、认证与私有推理字段，移除数组中的 `provider-data` 块 |
| `stream()` | 为单一来源创建缓冲器，顺序调用 `write(part)`，最后调用 `end()` 排空 |
| `usage(traces)` | 汇总各请求的 `input`、`output` 和 `cachedInput`，保留缺失标记 |

正文、公开推理摘要、Shell 标准输出与标准错误各使用独立缓冲器。更新凭据后新建过滤器。原有对象不会自动读取新值。

### 诊断文件

`diagnostics(directory, options)` 返回同步写入函数。调用 `log('INFO', 'run.started', {runId, version})` 追加一行 JSON。字段应为必要的标识、状态、耗时和错误码等标量。避免写入完整请求、认证头、文件正文或私有续传块。

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `level` | `INFO` | 从低到高为 DEBUG、INFO、WARN、ERROR |
| `maxFile` | 20 MiB | 单文件上限，配置以字节计 |
| `maxTotal` | 500 MiB | 轮转时为当前文件预留空间，再清理旧文件 |
| `days` | 14 | 轮转时按修改时间检查保留期 |
| `known`、`now` | 空列表、系统时钟 | 可注入敏感值和测试时钟 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>关联标识、跨块过滤与轮转</summary>

### 从轨迹定位一次异常

`Trace` 描述单次模型请求。一次 Agent 调用可能包含多个业务步骤、总结和重试。用 `requestId` 定位逻辑请求，`agentInstanceId` 与 `invocationId` 区分同一角色的多次发言。`kind: 'summary'` 的请求单列用量，网络重试留在原请求的 `retries` 中。

```mermaid
flowchart TD
    R[运行 R1] --> N[节点调用 N7]
    N --> A[Agent 调用 A3]
    A --> S[业务步骤 1]
    S --> T1[读取 C1]
    S --> T2[读取 C2]
    T1 --> F1[成功结果 C1]
    T2 --> F2[失败结果 C2]
    A --> X[业务步骤 2 修正 C2 的路径]
```

即使 C2 先返回，详情仍按调用 ID 配对。第二步修正路径不会擦除原失败。排查慢请求时，用 `startedAt` 和 `endedAt` 计算总耗时。`firstEventMs` 可能来自工具参数或公开摘要，`firstTextTokenMs` 才记录首段正文。缺失的时间戳不可当作零延迟。

### 跨块安全与文件轮转

流式过滤保留未结束行，并尽量保留跨行敏感值的潜在前缀。缓冲区超过 262,144 个 JavaScript 字符串代码单元时，输出替换标记并丢弃后续内容直到换行。完整行到达或调用 `end()` 后才交付安全文本。

写入前按 UTF-8 字节数核对大小。单条过大时写 `RECORD_TOO_LARGE`，连该记录也放不下时报 `LOG_LIMIT_TOO_SMALL`。轮转只匹配 `diagnostic-时间戳-随机标识.log`，按修改时间优先保留较新的文件，不清理其他命名的文件。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

| 记录 | 负责模块 | 用途 |
| --- | --- | --- |
| 运行历史 | [SQLite](../dao/README.md) | 获取运行快照、工具调用和检查点 |
| 持久事件和瞬时预览 | [Core 事件源](../core/README.md#本机-api)与 [HTTP 传输](../http/README.md#事件补读与背压) | 按运行内序号补读事件。瞬时片段缺失时用 `stream.gap` 提示，持久队列溢出则断开补读 |
| 模型请求 | [Agent](../agent-node/README.md) | 关联步骤、业务提交和最终正文，区分自然结束、显式完成与中断 |
| Shell 输出 | [Shell 工具](../tool-shell/README.md) | 分流处理输出，历史保留退出凭证和有界节选 |

-----

<a id="model-experience"></a>
## 模型体验

诊断文件不会直接进入模型请求。宿主可用过滤器处理工具输出，模型只收到执行器实际回填的内容。实际用量来自服务商返回值，不能用上下文估算补齐缺失字段。

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制

过滤器无法识别所有用户文件、命令输出和自由文本中的秘密。过滤后仍需限制历史与附件的访问范围。日志同步写入可能阻塞调用方，路径权限和磁盘空间错误须由宿主处理。保留期在轮转时检查，没有定时清理任务。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>验证方式</summary>

[实现入口](src/index.ts)和[临时目录测试](tests/log.test.ts)覆盖跨块标记、认证头、私有续传、用量和轮转范围。可从仓库根目录执行 `node --import tsx --test packages/log/tests/*.ts`。

</details>
