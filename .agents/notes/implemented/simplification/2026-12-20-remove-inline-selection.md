# Agent Note: 移除选区转换为组合模块

Status: implemented

## Problem

属性面板可以把选区改写成一个内联模块，同时移动布局并重新连接父子图。移除这项转换时，工作流和模块编辑器的入口、预览以及选区转换逻辑需要一起收口。

## Decision

工作流侧卡和独立编辑器都移除选区封装。工程模块可在模块库中创建，再从节点目录添加到工作流。现有组合实例继续按内联图保存，支持双击编辑和端口改接。属性面板的另存入口由[移除组合实例另存入口](2026-12-21-remove-save-instance-to-library.md)取代。

此决定取代[选区内联封装](../feature/2026-12-19-inline-selection.md)中的选区转换，与[工程资源独立创建](2026-12-18-remove-selection-to-module.md)及[模块与调用](../feature/2026-12-17-modules-and-workflow-calls.md)的资源库入口相容。

## Alternatives considered

仅移除属性面板按钮的改动较小，但会留下没有调用方的选区转换与确认逻辑，也遗漏独立编辑器入口。

## Consequences

[保存为模板](../feature/2026-12-21-workflow-template-save.md)使用整个工作流草稿。只复用部分步骤时，需要单独整理模块图和公开端口。此前生成的实例按存量图正常加载，无需迁移。

## Testing

[工作台浏览器用例](../../../../tests/e2e/studio.mjs)检查多选属性没有封装入口，并核对组合实例的属性操作。[组合实例端口测试](../../../../packages/client/tests/composite.test.ts)从已有父子图验证端口改接。
