# Agent Note: 桌面版只支持 Linux x64

Status: implemented

## Problem

桌面发行范围收窄到 Linux。仅删除安装命令仍会允许在 Windows 上解包，并保留依赖 AppData 与 ACL 的目录规则。

## Decision

[桌面构建](../process/2026-12-19-desktop-build-and-deb.md)只接受 Linux x64 主机的解包和 DEB 目标。[主进程与 Host](../architecture/2026-12-19-desktop-host-runtime-and-xdg.md)统一使用 XDG 路径和私有目录权限检查。原先的当前用户 NSIS 安装、快捷方式、漫游配置与本地数据分离随 Windows 桌面支持一并退出。

## Alternatives considered

只移除 NSIS 能保留 Windows 解包调试，但仍需维护两套目录权限与原生模块验证。共享终端和 Shell 仍服务 Web，保留其跨平台实现。

## Consequences

Linux 用户沿用原目录，发行只需验证 Linux 产物。Windows 用户没有新版桌面安装包，已有数据不会被迁移或删除。恢复支持需重新验证原生 PTY、目录权限和安装卸载。用 `npm run desktop:deb`、`npm run desktop:p0a` 和 `npm run test:desktop` 核对产物、Host 重启以及非 Linux 构建拒绝行为。
