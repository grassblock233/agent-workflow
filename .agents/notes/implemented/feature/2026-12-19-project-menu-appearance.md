# Agent Note: 工程菜单集中关闭、设置与帮助入口

Status: implemented

## Problem

独立的工程设置页会占用工作区，侧栏缺少调整本机外观的入口。桌面窗口共享一份应用配置，同一种实际配色可能来自系统，也可能由用户固定。只凭背景色无法准确回显选择。

## Decision

- [工程菜单](../../../../packages/client/src/projects/ProjectMenu.tsx)在展开时显示工程名和路径，常驻入口只显示齿轮和设置文字，避免和标题栏重复。关闭复用原有草稿确认、运行占用检查和编辑引用释放。帮助打开固定仓库地址，桌面复用受限外链桥接。
- 设置窗口提供通用设置、[工程设置](../../../../packages/client/src/library/ProjectSettings.tsx)和[模型配置](../../../../packages/client/src/library/ModelSettings.tsx)。旧的模型链接直接打开模型配置，保留当前画布。切换分类保留未提交的表单。工程设置只负责名称、路径迁移和工具授权。
- 通用设置提供浅色、深色与跟随系统。浏览器用 `weave.appearance` 存储固定选择，切回系统时删除。保留[系统配色与侧栏简化](../simplification/2026-12-18-system-theme.md)中移除全局设置路由、忽略旧主题键的决定，取代仅跟随系统和底部单按钮的限制。
- 桌面主进程通过 `setTheme` 校验并保存配置，沿用[标题栏与原生交互](2026-12-19-desktop-titlebar-and-native-interactions.md)的窗口广播。`themeSource` 驱动选项，`theme` 驱动渲染，选择同色固定主题也要广播。

## Alternatives considered

- 浏览器和桌面都使用网页存储可以省去桥接，但主进程及本地启动页面无法在工作台加载前得知用户选择。
- 把外观放在工程表单中容易让人误以为它会随工程同步。分开两个分类能明确生效范围。

## Consequences

主题切换保留编辑现场，关闭工程多一次菜单操作。两端分别保存偏好，桌面桥接需要同步维护预加载与客户端契约。浏览器验收覆盖刷新和恢复系统配色，Electron 测试核对非法值拒绝、配置落盘和多窗口同步。
