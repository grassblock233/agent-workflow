<p align="center">
  <img src="apps/desktop/assets/icons/128x128.png" width="88" alt="织序图标">
</p>
<h1 align="center">织序 Weave</h1>
<p align="center">在本地画布上编排多个 AI Agent，从需求讨论到代码交付。</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#内置模板">内置模板</a> ·
  <a href="docs/guides/walkthrough.md">工作台教程</a> ·
  <a href="docs/README.md">技术文档</a> ·
  <a href="#桌面版">桌面版</a>
</p>

## 核心特性

- **可视化编排**　在[画布](docs/guides/canvas.md)上连接输入、Agent、工具和出口，可以从节点目录添加模块，或调用同工程的其他工作流。
- **多 Agent 协作**　为不同角色配置模型和工具，让它们围绕同一议题讨论，或由编排器规划、成员自主认领并协同完成任务，在主画布查看团队子图与任务板。
- **人工审批**　在「待处理」中回答提问、核对任务计划，决定是否允许执行 Shell 命令。
- **Git 工作树隔离**　开发任务从已提交的代码出发，在独立工作树中修改文件。你可以先查看差异，再决定是否应用。
- **运行回溯**　从「运行历史」打开只读快照，沿着节点和子图查看当时的对话、工具调用与输出。

## 从一句需求到代码交付

> 做一个团队可用的任务清单，支持指派负责人、设置截止日期和筛选未完成任务。

在「软件开发」模板的「用户需求」节点填入这段话，保存并运行。你可以双击「需求分析」查看各角色的讨论。如果主持人追问“谁能修改负责人？”，你的回答会帮助设计规格编写者明确权限规则。

```mermaid
flowchart LR
    A[讨论需求] --> B[编写与审查规格] --> C[拆分任务]
    C --> D{人工审批}
    D -->|修改计划| C
    D -->|批准| E[执行与审查]
    E -->|通过| F[交付代码]
```

审批计划时，可以检查任务是否覆盖了权限规则。交付后，可通过[受审文件接口](docs/backend/api.md#10-仓库和受审文件)查看文件和差异，或下载 ZIP。只有你明确确认且满足[快进条件](docs/backend/api.md#11-应用到当前分支)，织序才会更新当前分支。详见[运行、返工与交付教程](docs/guides/run-and-deliver.md)。

## 内置模板

| 你想做什么 | 选择模板 | 工作流如何处理 |
| --- | --- | --- |
| 试跑或自行搭建流程 | 空白工程 | 将输入文本直接传到出口，无需模型密钥 |
| 比较几种方案 | 群聊 | 主持人组织多个角色围绕议题发言 |
| 把想法写成规格 | 需求分析 | 澄清需求，编写并审查设计规格 |
| 按任务动态分工 | Agent 动态执行 | 编排器规划并协调，成员认领任务，汇总者收集结果，审查者独立核对 |
| 在 Git 仓库中实现需求 | 软件开发 | 将需求分析、计划审批、代码执行和交付串成一条工作流 |

新建工程时，织序会把[模板内容](docs/guides/projects.md#5-模板)复制到工程目录。你可以自由修改工程中的工作流和角色，其他工程不受影响。

## 快速开始

准备 Git 和 Node.js 22.13 或更高版本（推荐 24）。在织序仓库根目录运行以下命令，已有的 `.env` 会保留。

```sh
npm ci
test -f .env || cp .env.example .env
npm run dev
```

1. 打开终端显示的本机地址。工作台和 API 只监听回环地址。
2. 在欢迎页新建「空白工程」，选择一个[已有提交的 Git 仓库根目录](docs/guides/workspace.md#3-工程-git-待处理)。工程文件保存在该目录的 `.weave/` 下。
3. 在默认工作流中选中「用户输入」，在「输入正文」填写「你好，织序」，点击「保存并运行」。选中出口，在侧卡「运行」核对返回的文本。

要体验多 Agent 协作，用「群聊」或「软件开发」模板新建工程，再从左下角「设置 → 模型配置」填写 API 密钥。Web 版也可以通过[环境变量](apps/server/README.md#配置)提供默认连接密钥。调用外部模型时，请留意发送给供应商的内容和调用费用。

> **本机执行权限**　文件工具只能访问绑定的工作区和授权目录。Git 工作树隔离文件变更，Shell 仍以本机进程权限执行，默认逐次审批。请核对完整命令和路径，开启免审批前先了解[授权范围](docs/backend/api.md#9-shell-授权)。

## 桌面版

Linux x64 桌面版支持多窗口、托盘后台运行和系统通知。桌面版使用独立的配置和数据库，供应商凭据需要单独设置。

在仓库根目录执行过 `npm ci` 后，运行 `npm run desktop:dev` 启动开发实例。运行 `npm run desktop:deb` 可在 `release/desktop` 生成 amd64 DEB 安装包和 SHA-256 校验文件。更多构建与打包命令见[桌面应用](apps/desktop/README.md)。

## 开发与贡献

| 任务 | 在仓库根目录执行 |
| --- | --- |
| 构建并启动生产版 Web 工作台 | `npm run build` 后执行 `npm start` |
| 检查 TypeScript 类型 | `npm run check` |
| 运行离线测试 | `npm test` |
| 单独运行桌面测试 | `npm run test:desktop` |
| 运行[浏览器回归](tests/e2e/README.md) | 首次执行 `npx playwright install chromium`，构建 Web 工作台后运行 `npm run test:e2e` |
| 校验决策笔记 | `npm run verify-notes` |

- **参与开发**　[架构与包分工](docs/development/architecture.md#4-包分工与源码依赖) · [贡献指南](CONTRIBUTING.md)
- **了解测试覆盖**　[测试策略](docs/development/testing.md) · [验收场景](docs/development/acceptance.md) · [验收记录](tests/README.md)

[真实供应商测试](tests/live/README.md)需单独启用，会产生调用费用。
