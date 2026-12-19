# 织序 Weave

在本机连接工作流节点、运行 Agent、审批工具调用并查看交付。使用 Node.js 22.13 以上版本，推荐 Node.js 24。工作台和 API 只监听回环地址。

## 本地使用

```sh
npm ci
cp .env.example .env
npm run dev
```

已有 `.env` 可以直接编辑。打开终端给出的本机地址进入欢迎页，选择目录新建工程或打开已有工程；工程数据保存在该目录的 `.weave/` 下。工作台提供多标签编辑、上下文池、模型库、Agent 节点库、可复用模块与工作流调用、运行历史与工程设置；同一画布承载编辑、执行、等待与只读快照，右侧卡片查看节点、属性、运行过程和当前工程的 Git 变更，底部面板处理待处理、问题、输出与交付及工程终端，运行控制提供启动与终止。空白模板可用于搭建[基础工作流](docs/guides/projects.md#5-模板)，需求分析与软件开发模板分别提供规格编写和 Git 任务执行流程，群聊与 Agent 动态执行模板分别提供主持讨论和动态成员/子图执行流程。工作流、角色、模块与模板按当前定义维护，不提供历史版本选择或模板升级；包含 Agent 的工作流需要在模型库配置模型和凭据，或在环境变量中提供默认连接密钥。[工作台教程](docs/guides/walkthrough.md)演练启动、并行、提问、子图与历史，[运行与交付教程](docs/guides/run-and-deliver.md)说明审批、返工、交接与交付操作。

Shell 直接在本机运行，默认逐次审批。运行免审批和工作区免审批的[生效范围](docs/backend/api.md#9-shell-授权)不同。请核对完整命令和路径。文件工具以绑定的工作区及授权目录为范围。数据库、诊断日志和工作树保留在本机。配置参考见[服务入口](apps/server/README.md)。

执行模板基于已提交的 HEAD 创建独立工作树。交付后可从受审提交查看文件、差异或下载 ZIP。只有在你明确确认且满足[快进条件](docs/backend/api.md#11-应用到当前分支)时才更新当前分支。

## 构建和验证

```sh
npm run build
npm start
```

使用 `npm test` 执行离线测试，`npm run check` 仅检查 TypeScript 类型，`npm run verify-notes` 验证决策记录，`npm run test:desktop` 运行桌面用例。浏览器测试需要执行 `npx playwright install chromium`，生产构建后运行 `npm run test:e2e`。验收场景见[工作台验收场景](docs/development/acceptance.md)，测试入口与覆盖见[测试策略](docs/development/testing.md)。

## 桌面版

Linux 和 Windows 的 x64 桌面版复用同一套工作台构建产物和 Server 服务工厂，通过 Electron 主进程与随包 Host 启动，使用独立的配置、数据、状态和缓存目录，不读取 Web 的 `.env`、数据库或供应商密钥。初次安装或开发前在仓库根执行 `npm ci` 安装锁定依赖，包括 Electron、electron-builder、esbuild、终端组件与 `node-pty`；`npm run desktop:build` 执行类型检查、Web 构建并生成 `apps/desktop/.desktop-build`，`npm run desktop:dev` 在仓库内隔离目录启动开发实例，`npm run desktop:pack` 生成解包应用，`npm run desktop:deb` 在 Linux 上生成 amd64 DEB，`npm run desktop:win` 在 Windows 上生成未签名的 x64 NSIS 安装程序，安装包及 SHA-256 文件均输出到 `release/desktop`，`npm run desktop:p0a` 在解包应用上验证 Electron Node 模式与 SQLite，`npm run test:desktop` 运行桌面测试。桌面主窗口以固定来源 `weave-app://app/` 加载随包工作台并只通过主进程代理访问 API；Host 以独立凭证鉴权，主进程私有持有会话并代理 SSE 与下载。桌面版支持多窗口与标题栏交互、托盘后台驻留、系统通知、统一退出确认、工程终端会话以及 Host/渲染器故障恢复；托盘与关闭隐藏按 StatusNotifier 可用性回退到最小化，退出时在处理草稿与运行风险后冻结写入并等待 Host 收尾。随包 Host 携带目标平台的 `node-pty` 原生模块，桌面与 Web 默认使用真实 PTY；仅在原生模块缺失、ABI 不匹配或启动失败时退回受限 shell，属于错误恢复路径。打包与清理说明见[桌面应用](apps/desktop/README.md)。目录、通信约束、安全边界与接线见[桌面应用](apps/desktop/README.md)。

## 工程入口

从[文档总览](docs/README.md)查找教程与接口，按[架构与包分工](docs/development/architecture.md#4-包分工与源码依赖)进入各包说明。[测试策略](docs/development/testing.md)说明测试入口，[工作台验收场景](docs/development/acceptance.md)列出跨模块验收场景。[贡献指南](CONTRIBUTING.md)说明本地开发与提交约定。

[验收记录](tests/README.md)列出需求审查结果与覆盖限制。[浏览器回归](tests/e2e/README.md)说明核心场景。[真实供应商测试](tests/live/README.md)需单独启用并产生费用。
