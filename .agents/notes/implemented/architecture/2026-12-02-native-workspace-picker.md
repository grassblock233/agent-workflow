# Agent Note: 本机文件夹选择替代工作区终端确认

Status: implemented

## Problem

绑定工作区要求手输绝对路径再切到后端终端输入 `yes`。选择目录与允许绑定本来是同一个用户动作，分成两步增加输入错误和使用成本。

## Decision

[工作区路由](../../../../src/server/app.ts)只接受空对象并打开服务端 Windows 桌面的原生文件夹选择器。用户选定目录即允许绑定，路径由选择器交还服务；HTTP 调用方不能指定路径。取消不创建绑定，不重置浏览器会话。目录类型、可写性和身份校验仍然保留。

本决定只接管[原生 Shell 审批](2026-12-01-native-shell-approval.md)中的工作区终端确认；命令仍逐次批准。与[聊天工作台提案](../../proposed/architecture/2026-12-02-dual-workflow-chat-workbench.md)的工作区入口部分重叠，提案沿用当前接口。已否决的[浏览器目录持久化](../../rejected/feature/2026-12-01-weave-persistence-and-editable-artifacts.md)保持关闭。

[Windows 适配器](../../../../src/server/workspace-dialog.cs)以 `FOS_PICKFOLDERS` 打开 `IFileDialog`，共享资源管理器的地址栏和导航窗格，只返回真实文件系统目录。Windows PowerShell 继续以 STA 调用适配器；不依赖新版 PowerShell，也不回退到旧式目录树。

创建对话框前，STA 线程优先切到 Per-Monitor DPI Awareness V2，关闭后恢复原设置。这样 Windows 不必按 PowerShell 宿主的旧 DPI 模式对窗口做位图拉伸；不修改系统缩放或整个进程的 DPI 模式。Windows 不支持 V2 时尝试 V1，再沿用宿主设置。

## Alternatives considered

- 使用和 Markdown 完全相同的浏览器文件控件可复用控件，但文件和目录选择都不会向应用提供后端需要的绝对本机路径。
- 保留手输路径、直接取消审批可以兼容更多平台，却使发出同源 API 请求等同于授权任意目录，不满足显式选择要求。

- 沿用 Windows PowerShell 自带的 WinForms `FolderBrowserDialog` 无需 COM 适配，但该运行时显示旧式树状对话框，缺少用户要求的地址栏和导航窗格。

## Consequences

选定后无需切到终端，空目录也可选择。当服务不在 Windows 交互式桌面上运行时，无法建立新的工作区绑定；已有绑定和命令审批边界不变。COM 适配依赖固定接口的方法顺序，不引入桌面框架或部署依赖。

## Verification

[HTTP 集成测试](../../../../tests/run-service.test.ts)用替身检查跨源拒绝、拒绝请求指定路径、取消不落盘、重复开启冲突、成功返回真实路径与后续规格导入。使用 Windows PowerShell `Add-Type` 编译适配器，并在 STA 线程检查 DPI V2 设置和恢复；原生对话框的显示和选择需在 Windows 桌面验收。
