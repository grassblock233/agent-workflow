# Agent Note: 选区封装只生成内联实例

Status: implemented

选区转换已由[移除选区转组合模块](../simplification/2026-12-20-remove-inline-selection.md)取代。组合实例的端口改接、另存与复制继续适用。

## Problem

[移除选区封装](../simplification/2026-12-18-remove-selection-to-module.md)避免了修改草稿时同步创建工程资源。文本图需要把已有局部流程组织成可继续编辑的层级，手工移动会丢失扇出与端口身份。

## Decision

恢复文本图的选区封装，取代[模块与调用](2026-12-17-modules-and-workflow-calls.md)中创建资源与改写原图的联动。候选图在副本内重连，外部与内部按来源合并端口。压缩后成环或无法保留调度含义时拒绝操作。预览明确提示外部消费者等待整个实例成功。确认只产生一项编辑历史。另存与重新添加都复制定义，各自持有自己的布局。

## Alternatives considered

直接写入资源后再让编辑器撤销需要跨窗口判断资源能否删除。仅复制选中节点到新图会丢失调用关系和外部依赖，无法核对执行先后。

## Consequences

同一来源的副本可能逐渐不同。端口接线以稳定身份定位，名称与顺序可变，删除和改接需同时处理父子两层。保留内部控制，跨界控制暂时拒绝。测试见[组合实例端口](../../../../packages/client/tests/composite.test.ts)。
