# 织序 Weave

在本机连接工作流节点、运行 Agent、审批工具调用并查看交付。使用 Node.js 22.13 以上版本，推荐 Node.js 24。工作台和 API 只监听回环地址。

## 本地使用

```sh
npm ci
cp .env.example .env
npm run dev
```

已有 `.env` 可以直接编辑。打开终端给出的本机地址进入欢迎页，选择目录新建工程或打开已有工程；工程数据保存在该目录的 `.weave/` 下。工作台提供多标签编辑、上下文池、模型库、Agent 节点库、可复用模块与工作流调用、运行历史与工程设置；从顶部运行填写本次输入，在所属标签的运行视图中查看执行画布、节点与边详情、日志、待办、上下文和交付，并可暂停、继续、取消、局部重跑或单节点试跑。空白模板可用于搭建[基础工作流](docs/guides/projects.md#5-模板)，需求分析与软件开发模板分别提供规格编写和 Git 任务执行流程，群聊与 Agent 动态执行模板分别提供主持讨论和动态成员/子图执行流程。包含 Agent 的工作流需要在模型库配置模型和凭据，或在环境变量中提供默认连接密钥。[运行与交付教程](docs/guides/run-and-deliver.md)说明审批、返工、交接与交付操作。

Shell 直接在本机运行，默认逐次审批。运行免审批和工作区免审批的[生效范围](docs/backend/api.md#9-shell-授权)不同。请核对完整命令和路径。文件工具以绑定的工作区及授权目录为范围。数据库、诊断日志和工作树保留在本机。配置参考见[服务入口](apps/server/README.md)。

执行模板基于已提交的 HEAD 创建独立工作树。交付后可从受审提交查看文件、差异或下载 ZIP。只有在你明确确认且满足[快进条件](docs/backend/api.md#11-应用到当前分支)时才更新当前分支。

## 构建和验证

```sh
npm run build
npm start
```

使用 `npm test` 执行离线测试，`npm run check` 仅检查 TypeScript 类型，`npm run verify-notes` 验证决策记录。浏览器测试需要执行 `npx playwright install chromium`。生产构建后运行 `npm run test:e2e`。

## 工程入口

从[文档总览](docs/README.md)查找教程与接口，按[架构与包分工](docs/development/architecture.md#4-包分工与源码依赖)进入各包说明。[测试策略](docs/development/testing.md)列出跨模块验收场景。[贡献指南](CONTRIBUTING.md)说明本地开发与提交约定。

[验收记录](tests/README.md)列出需求审查结果与覆盖限制。[浏览器回归](tests/e2e/README.md)说明核心场景。[真实供应商测试](tests/live/README.md)需单独启用并产生费用。
