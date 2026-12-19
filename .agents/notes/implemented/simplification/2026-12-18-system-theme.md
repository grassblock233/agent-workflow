# Agent Note: 工作台移除全局设置并跟随系统配色

Status: implemented

## Problem

侧栏底部的存储说明长期占用导航空间。移除全局设置后，旧的主题偏好可能让用户停留在无法通过界面更改的配色中。

## Decision

侧栏的页面列表以工程设置结尾，底部单独保留“返回欢迎页”。工作台移除存储说明框和全局设置页。欢迎页、工作台和画布通过 CSS 的 `prefers-color-scheme` 响应系统变化，忽略本机的 `weave.theme`。

## Alternatives considered

仅删除设置入口可以保留旧链接，但仍能通过地址访问已取消的选项。删除对应路由后，旧链接沿用工程内未知页面的工作流回退规则。

## Consequences

[工程菜单与外观偏好](../feature/2026-12-19-project-menu-appearance.md)取代底部单按钮和只跟随系统的限制。移除全局设置路由、忽略旧 `weave.theme` 值的决定仍有效。

直接进入工程也能同步系统配色。用户无法固定主题或一键恢复默认布局，已有面板偏好与工程数据保持不变。

本决定更新[工作台契约](../feature/2026-12-16-workbench-contract.md)的主题规则、[欢迎页与工程外壳](../feature/2026-12-17-welcome-and-project-shell.md)的主题入口及[工作台](../feature/2026-12-17-studio-workbench.md)的导航范围。已拒绝的多智能体设计方案与界面配色无关。
