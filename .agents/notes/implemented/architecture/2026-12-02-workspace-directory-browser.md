# Agent Note: 工作区浏览限定在服务账号主目录

Status: implemented

## Problem

[原生选择器](2026-12-02-native-workspace-picker.md)把绑定授权留给显式选择，但只适用于服务端的 Windows 交互桌面。用工作台自身的弹窗替代时，路径改由 HTTP 调用方传入，需要定义明确的目录边界，不能直接接受绝对路径。

## Decision

`GET /api/workspaces/directories` 只返回服务账号主目录内的目录名称及导航路径，`POST /api/workspaces` 使用同一个解析器重新核验提交路径。解析器逐级检查目录与链接，并用原生真实路径核验边界。客户端使用服务返回的路径，不推断服务的操作系统。只有绑定成功才替换会话，取消或失败保留原绑定和草稿。

本决定替换旧笔记中的 Windows 选择方式与 HTTP 绑定协议，保留显式选择与绑定合并的原则。[工作台接入提案](../../proposed/architecture/2026-12-02-dual-workflow-chat-workbench.md)复用新接口；[原生 Shell 审批](2026-12-01-native-shell-approval.md)仍逐条执行，与目录选择无关。[浏览器目录持久化](../../rejected/feature/2026-12-01-weave-persistence-and-editable-artifacts.md)仍不采用。

## Alternatives considered

- 保留各系统原生弹窗可使用桌面导航和任意磁盘，但依赖服务所在桌面和各自适配，无法在无桌面会话时提供相同体验。
- 浏览器系统选择器可以取得浏览器本机的文件句柄，但该设备未必是服务机器，句柄不能作为服务本地工作区路径。
- 输入绝对路径最直接，也能选择其他盘，但会让同源请求任意指定服务账号能访问的目录，超出本入口的路径边界。

## Consequences

三个平台共用界面和接口；新绑定不能选择主目录之外的磁盘或通过链接进入其他树。已有记录继续使用原绝对路径和目录身份，不迁移。路径校验不是操作系统沙箱，也不保证隔离能在校验与使用之间并发改动目录树的本地写入者；它不替代逐条命令审批。

## Verification

默认测试使用临时目录和进程内 HTTP，不启动 Git 或监听端口。跨平台验收在各系统上运行 `node --import tsx --test tests/workspace-directories.test.ts`，Windows 使用真实目录联接。浏览器另验换绑、取消、错误恢复、焦点、窄屏和两种配色。
