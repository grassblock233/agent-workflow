# Agent Note: sameAnswers 改为顺序无关的深比较

Status: implemented

## Problem

`questionQueue.ts` 的 `sameAnswers` 用 `JSON.stringify(left) === JSON.stringify(right)` 判断两份答案是否相同，对对象键的插入顺序敏感。`{ q1: ..., q2: ... }` 与 `{ q2: ..., q1: ... }` 内容一致但会被判为不等。

调用方 `todoDraft.reconcile()` 用它比较 `cleanAnswers(server, record.answers)` 与 `server.draft`。`cleanAnswers` 按 `server.questions` 顺序重建对象，键顺序稳定；但服务端 `submit(item, rev, answer, draft=true)` 直接 `structuredClone(answer)` 不规范化键顺序，草稿若来自 API 直提、旧客户端或不同填写顺序，键顺序可能不同。此时 `sameAnswers` 误判为「内容不同」，触发 `conflict: true`，阻止草稿正常同步，用户在重开问答框后会看到虚假冲突。

## Decision

把 `sameAnswers` 改为递归的、键顺序无关的深比较：
- 原始值用 `===`；
- 数组保持顺序逐项比较（选项顺序有意义）；
- 对象取双方 `Object.keys().sort()` 后按键名对齐递归比较，键名与数量都须一致。

语义与 `node:assert.deepEqual` 一致，但不引入运行时依赖。

## Alternatives considered

- 用 `JSON.stringify` 前先对对象键排序（replacer 递归）：需要为每个对象构造排序副本，额外分配且实现更绕；直接递归比较更清晰。
- 引入 `lodash.isEqual` 等依赖：项目刻意保持零依赖，不值得为此引入。
- 在服务端 `submit` 时规范化 draft 键顺序：能从源头缓解，但无法处理已有历史数据与其它客户端，且比较函数本身仍应健壮，故选择修比较函数。

## Consequences

- **收益**：消除因键顺序导致的虚假草稿冲突；`sameAnswers` 语义变为真正的「内容相等」。
- **代价**：递归比较在极大答案对象上比 `JSON.stringify` 略慢，但答案规模通常是几题几选项，可忽略。
- **行为变化**：此前依赖字符串严格相等（含键顺序）的调用方现在按内容相等判断；当前唯一调用方 `reconcile()` 正需要内容相等语义。

## Verification

`packages/client/tests/questionQueue.test.ts` 新增「sameAnswers 忽略对象键顺序，只比较实际内容」，覆盖顶层键乱序、嵌套 Choice 键乱序、以及内容不同仍判不等；修复前该测试失败，修复后通过。完整 `npm test` 735 通过 / 7 失败（7 项为沙箱 root 权限断言，与本改动无关），`npm run check` 通过。
