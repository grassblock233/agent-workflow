# Agent Note: 按工程恢复打开的工作流标签

Status: implemented

## Problem

从欢迎页进入工程会选中模板默认工作流，工作台还会补齐所有工作流。关闭的标签因此重新出现，也无法保留空白工作台。

## Decision

[欢迎页](2026-12-17-welcome-and-project-shell.md)只传工程 ID。工作台在工程加载成功后读取 `weave.studio.tabOrder.<工程 ID>`，用 `{ tabs, active }` 保存当前标签顺序和选中项。工作流链接优先选中目标。空列表和缺少记录均保持空白。

沿用[标签排序](2026-12-21-workflow-tab-order.md)的旧数组作为打开列表，去重并过滤已删除项。[桌面窗口偏好](2026-12-19-desktop-titlebar-and-native-interactions.md)中的选区、视口和草稿仍由窗口独立管理。侧栏排序、运行快照和子图导航独立生效。

## Alternatives considered

忽略旧记录可以避免恢复上次拖动后关闭的标签，但会丢掉用户已整理的顺序。保留旧数组能利用已有信息，后续每次关闭都会更新记录。

## Consequences

新工程保留模板工作流供手动打开。多个页面各自编辑，同一工程最后一次写入决定下次恢复的布局。清除本地存储会丢失布局，未保存内容仍受离开确认保护。

## Verification

[工程单测](../../../../packages/client/tests/projects.test.ts)覆盖旧数组、无效记录和选中项回退。[欢迎页验收](../../../../tests/e2e/welcome.mjs)检查首次进入和重新打开，[工作台验收](../../../../tests/e2e/studio.mjs)检查拖动后刷新。
