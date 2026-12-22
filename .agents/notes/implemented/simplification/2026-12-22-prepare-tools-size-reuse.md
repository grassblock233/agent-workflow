# Agent Note: prepare 预算一次工具序列化长度，避免多轮候选重复序列化

Status: implemented

## Problem

[context](../../../../packages/context/src/index.ts) 的 `prepare` 在压缩时会对同一份 `o.tools` 反复调用 `build`：初始快照一次，之后每轮压缩候选一次（最多三轮）。每次 `build` 都进入 `estimate` → `local`，而 `local` 用 `chars(JSON.stringify(tools))` 重新序列化整份工具定义。工具定义含全部工具的 JSON Schema，可能很大；一次 `prepare` 因此把同一份定义序列化多次。

## Decision

`local` 与 `estimate` 增加可选末位参数 `toolsSize`，表示已预算的工具定义序列化字符数；不传时仍按原逻辑自行序列化，公共调用方行为不变。`prepare` 在构建 `build` 闭包前对 `o.tools` 计算一次 `chars(JSON.stringify(o.tools))`，随后每次 `build` 通过 `estimate(..., toolsSize)` 透传。同一份工具定义在一次 `prepare` 内只序列化一次。

## Alternatives considered

- 在 `local` 内用 `WeakMap<Definition[], number>` 按数组引用缓存：会让纯函数带上按引用缓存陷阱——调用方若就地修改同一数组，缓存会返回过期估值，且不具备参数透传的显式性。
- 把工具大小塞进 `Policy` 或 `Prepared` 等结构：污染数据模型，只为省一次计算不值得。
- 不优化：多次序列化大 Schema 在压缩热路径上是可观的重复开销，且改动成本很低。

## Consequences

- **收益**：一次 `prepare` 内工具定义只序列化一次；压缩轮数越多省得越多，且 `estimate` 的其余调用方无需改动。
- **代价与边界**：`toolsSize` 是调用方与 `local`/`estimate` 之间的新约定，传错值会让估值偏差，但只有 `prepare` 这一处内部调用使用，且预算逻辑紧邻使用点。调用方必须保证传入的值与当前 `tools` 一致——`prepare` 里 `o.tools` 在整个函数内不变，满足该前提。

## Verification

`packages/context/tests/context.test.ts` 的「预算工具序列化长度可复用且与自行计算一致」断言传入预算值与 `local`/`estimate` 自行计算的结果完全相等，覆盖新增可选参数与原有默认路径。
