# Agent Note: 收紧工作流谓词和处理器结果的校验

Status: implemented

## Problem

图定义和处理器结果原先只检查部分结构。条件的大小比较可以指向非数字端口，`eq`、`ne`、`contains` 可以带与内置端口类型明显不符的常量；重复的普通控制边不会被拒绝；`waiting` 可以返回空、重复或非字符串等待 ID，`expand` 可以使用非法版本，`drain` 可以列出阻塞节点，`feedbackLimit` 也接受非正数。前端或自定义模块传入这些值后，图能保存并开始运行，直到执行或恢复时才失败。

## Decision

[图校验](../../../../packages/workflow/src/graph.ts)在定义阶段按端口类型检查条件常量：数字比较只接受 `Number`、`JSON` 或未登记的业务类型输入及数字比较值，`contains` 对内置类型接受 `String`、`File`、`Directory` 或 `JSON`，保留路径字符串的子串匹配，`eq`、`ne` 拒绝与 `String`、`Number`、`Boolean` 不符的常量，错误为 `INVALID_CONDITION_TYPE`。业务类型和 `JSON` 的深层形状仍留待运行时确认。同一来源、目标和分支条件的重复控制边报 `DUPLICATE_EDGE`。

[调度器](../../../../packages/workflow/src/index.ts)在执行前检查处理器结果。`waiting` 必须返回非空且不重复的字符串等待 ID，`expand` 版本必须为正安全整数，`drain` 只能列出当前子图中未失败、阻塞、取消、跳过或被替换的节点；构造选项 `feedbackLimit` 必须是正安全整数，未知返回状态报 `INVALID_OUTCOME`。失败原因继续通过 `slot.reason` 和运行终态传出。

[引擎文档](../../../../packages/workflow/README.md)记录对应契约，[图引擎测试](../../../../packages/workflow/tests/graph.test.ts)覆盖条件类型、重复控制边、等待 ID、扩展版本、未知状态、drain 和反馈额度配置。

## Alternatives considered

只在运行时保留现有检查可以少改代码，但校验失败会晚到模型调用或恢复之后，页面也无法在保存前定位条件错误；因此把端口类型可判定的部分提前到定义校验。

只依赖 TypeScript 类型可以避免运行时分支，但处理器来自宿主和宿主模块，反序列化后的值或自定义返回仍可能绕过类型；因此保留运行时检查。静默忽略重复控制边可以兼容旧数据，但无法帮助作者发现重复连线，维护者也很难在错误中定位，所以服务端与客户端保持一致，直接拒绝。

## Consequences

错误的条件、等待、扩展、冻结列表和配置现在会在保存、启动或节点执行时明确失败，不再等到依赖节点或恢复阶段才暴露。合法图、正版本号、唯一等待和正常任务冻结行为不变；无法静态判断的 `JSON` 与业务类型端口继续在运行时检查。新增错误码和校验属于跨图定义与宿主返回值的契约，自定义模块升级时需要按此检查自己的返回结果。
