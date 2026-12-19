# Agent Note: 桌面入口按平台独立打包为 DEB 或 NSIS

Status: implemented

## Problem

根 `vite build` 会清空根 `dist`，而桌面产物需要同时包含主进程、预加载、可执行的 Host、Web 构建、模板、页面、图标与许可证。Host 依赖 workspace TypeScript 包、DAO 的 `001.sql`、`tool-file` 的搜索 Worker 与 npm 生产依赖；安装后没有源码、`tsx`、Vite 或仓库 `node_modules`，因此不能沿用开发期的模块解析。electron-builder 在当前工作区中会把根 `node_modules` 当作无生产依赖应用的依赖树收集进 `app.asar`，还需明确应用标识、安装路径、资源清单和校验值，避免覆盖 Web 构建产物或把敏感文件带入包。

## Decision

- 根 `allowScripts` 仅按锁定版本允许 esbuild 准备构建二进制文件。electron-builder 间接引入的 electron-winstaller 为 Squirrel.Windows 选择 7-Zip，本项目不构建 Squirrel 安装包，因此拒绝该脚本。升级 esbuild 需重新审查授权。

- [构建脚本](../../../../apps/desktop/scripts/build.mjs)先执行根 `npm run check` 与根 Vite 构建，再把根 `dist` 复制到独立的 `apps/desktop/.desktop-build/resources/web`，不覆盖根 `dist`。主进程与预加载用 esbuild 打包为 CJS，只保留 `electron` 为外部依赖；Host 与工具 Worker 打包为 ESM，保留 Node 内建模块，并注入 `createRequire(import.meta.url)` 以兼容被 bundle 的 CJS 依赖中的动态 `require`。DAO 的 `001.sql` 复制到 Host 目录，搜索 Worker 改为从 `packages/tool-file/src/search.ts` 编译为独立 ESM 文件，以避免依赖 `tsx`。
- Host 资源采用允许清单：`host/`、`web/`、`templates/`、`pages/`、`icons/` 与 `licenses/`。模板逐文件只复制 JSON 并与源码枚举核对；构建脚本生成随包 npm 组件的第三方声明，复制 Electron 与 Chromium 许可证，写入 `resources/manifest.json`，记录应用标识、版本、Electron 版本及每个资源的尺寸与 SHA-256。构建校验必需资源、Web 入口引用、禁止路径（`.env`、`.git`、`node_modules`、测试、`data/`、`logs/`、隐藏文件和 source map）、符号链接与构建机绝对路径；构建目录资源归一化为 0644/0755。
- [打包脚本](../../../../apps/desktop/scripts/package.mjs)提示检查 `.desktop-build/resources` 清单后，以 `.desktop-build` 为应用目录调用 electron-builder，仅在 Linux x64 生成 DEB、在 Windows x64 生成未签名 NSIS。两者禁用自动发布，产物按平台清理。Windows 向导使用当前用户安装和快捷方式，关闭提权与签名，保留图标和版本信息，输出到 `release/desktop`。`electronDist` 指向根 `node_modules/electron/dist` 中已验证的 Electron 解包目录；`files` 只允许 main、preload 与 package.json，并使用 `!node_modules/**` 排除工作区依赖收集；`extraResources` 把资源放到应用 `resources/`。`desktop:win` 生成 `weave-desktop_<version>_x64.exe` 与同名 `.sha256`，`desktop:pack` 生成对应平台的 `linux-unpacked` 或 `win-unpacked` 供无源码验证；`desktop:deb` 生成 `weave-desktop_<version>_amd64.deb` 与同名 `.sha256`，并在 `dpkg-deb` 可用时检查包元数据和文件清单。脚本设置进程 umask 为 022，并在Linux 构建阶段归一化权限。
- 应用显示名为“织序 Weave”，包名为 `weave-desktop`，Windows 可执行文件带 `.exe` 后缀，`appId` 与 `desktopName` 为反向域名 `com.weave.app`。暂存的 `package.json` 写入 `desktopName`，配置启用 `linux.syncDesktopName`，使 Electron 的 app_id/WM_CLASS、`/usr/share/applications/com.weave.app.desktop` 与桌面条目 `StartupWMClass` 一致；Linux 安装目录由 electron-builder 按 ASCII 产品名落到 `/opt/weave-desktop`。图标、许可证、第三方声明与资源清单随包进入 `resources/`。
- 开发入口 `desktop:dev` 在仓库 `.desktop-dev` 下设置隔离的四个 XDG 根，并设置 `WEAVE_DESKTOP_DEV=1` 使用独立的开发桌面标识，不读取正式用户数据；它不用于替代发布安装验证。electron-builder 生成的默认控制脚本只做系统集成、桌面条目与图标数据库更新、沙箱辅助程序权限检查及 AppArmor 配置，不创建或改写用户 XDG 目录。根命令转发到这些脚本，现有 `check`、`test`、`dev`、`build` 与 `start` 保持原入口。
- 桌面 Host 的运行时选择、XDG 目录与进程边界见[桌面 Host 运行时与 XDG](../architecture/2026-12-19-desktop-host-runtime-and-xdg.md)，桥接鉴权与协议代理见[桌面通信决策](../architecture/2026-12-19-desktop-transport-bridge.md)；本决策覆盖构建产物与安装包格式。

## Alternatives considered

- **从 Linux 交叉构建 Windows 安装器。** 可以共用一台打包机，但要单独准备 Windows Electron 运行时、Wine 与平台相关的验证流程。原生打包复用当前平台的 Electron 二进制，代价是 Windows 安装和卸载需要在 Windows 主机验证。

- **Host 继续通过 `tsx` 运行 TypeScript 或复制仓库 `node_modules`。** 开发和打包步骤更少，但安装后需要 TypeScript 运行时或仓库依赖布局，无法满足没有 Node、npm 与源码时的启动要求；单个 bundle 把 workspace 与生产依赖显式编入。
- **用 `tsc` 输出每个 workspace 包并保留外部生产依赖。** 可以保留源码结构，但需要解析 npm 依赖闭包、安装布局与许可证，当前依赖都是 JS 包，打包与动态资源处理更直接。
- **把 Web、模板全部放进 `app.asar`，或继续输出到根 `dist`。** `asar` 内路径不利于 Host 与模板的真实路径读取，根 `dist` 会被后续 Vite 构建清空；因此资源放在应用 `resources/`，产物放在独立 `release/desktop`。
- **沿用 electron-builder 的自动依赖收集，或在发布配置里关闭文件过滤。** 当前暂存应用没有生产依赖时收集器会接受工作区根 `node_modules`，把开发工具与无关包带进包；使用显式允许清单与 `!node_modules/**` 排除，并保留模板、许可证与清单生成作为独立校验。
- **在安装脚本中创建用户目录或初始化用户配置。** 安装脚本以 root 运行，不应触碰每个用户的 XDG 根；用户数据由普通用户的首次启动创建和保留。

## Consequences

- 收益：各平台安装包可在没有 Node、npm、`tsx`、Vite 或仓库源码的环境启动 Host；根 Web 构建与桌面资源互不覆盖；资源清单与 `dpkg-deb` 元数据可重复核对；Electron 版本固定并使用同一份已验证的二进制。
- 代价：`desktop:build` 每次先跑类型检查和 Web 构建，耗时高于单独 bundle；Host 新增动态引用的文件或模板目录时必须同步复制逻辑与清单允许规则；`electronDist` 依赖根 `node_modules/electron/dist` 这一安装布局，Electron 升级或包管理器布局变化时需重新验证；仓库未声明应用自身许可证，当前包内只含第三方组件声明与 Electron/Chromium 许可证。未签名安装包可能触发 Windows 发布者警告。打包前还需下载 Electron 二进制或使其缓存可用。

## Testing

[构建清单测试](../../../../apps/desktop/tests/manifest.test.ts)核对 Windows 安装器文件头、摘要、解包目录、资源哈希与完整性、Web 入口引用、模板与源码一致、敏感路径与构建机路径排除、Host 不依赖 `tsx`/Vite、预加载暴露面及 electron-builder 配置；[DEB 测试](../../../../apps/desktop/tests/deb.test.ts)用 `dpkg-deb -I/-x` 核对包元数据、控制脚本、桌面条目、图标、资源清单、文件权限与 SHA-256；[Electron 窗口测试](../../../../apps/desktop/tests/electron-app.test.ts)在显示会话与构建产物可用时验证解包应用；[P0-A 脚本](../../../../apps/desktop/scripts/p0a.mjs)在当前平台解包目录的真实可执行程序上验证 Node 模式、SQLite 与 Host 重启。
