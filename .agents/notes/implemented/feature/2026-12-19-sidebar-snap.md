# Agent Note: 侧栏双向拖动

Status: implemented

## Problem

拖到最窄时，继续挤压会让导航文字失去可读空间。松手提示遮挡工作区，收起后分隔条消失，用户又得移到顶部才能展开。

## Decision

保留[连续拖动](2026-12-19-sidebar-continuous-drag.md)和[宽度偏好](2026-12-19-sidebar-overdrag-collapse.md)，取消阻尼预览与松手提示。展开宽度停在 180px，继续左移 68px 立即收起。图标栏保留同一个分隔条和指针捕获，向右拖 44px 展开。反向切换至少要从指针走过的极值回拉 44px，避免在临界点反复跳动。普通调宽跟手，切换时复用工作台的宽度过渡。

## Alternatives considered

松手才切换可以撤回误操作，但反馈晚。保留分隔条后，同一次手势就能撤回。左右共用一个触发位置更容易实现，但从图标栏拉开要经过很长一段没有反馈的距离。

## Consequences

指针与边缘在吸附期间会短暂分离。松手才保存偏好，取消或丢失捕获恢复起始状态。[几何测试](../../../../packages/client/tests/panelOverscroll.test.ts)检查阈值，[浏览器用例](../../../../tests/e2e/studio.mjs)检查中断、反向拖动和调宽。窄窗口与右侧卡片沿用原交互。
