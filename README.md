# 织序 WEAVE

## 启动

需要 Node.js 22.13+（推荐24），首次启动需安装依赖和配置环境变量：

```sh
# 全局安装 TypeScript 编译器
npm install -g typescript
npm install
# 在 .env 填写 DEEPSEEK_API_KEY
cp .env.example .env
```

启动开发服务器：

```sh
npm run dev
```

生产构建与启动：

```sh
npm run build
npm start
```

## 后端日志

终端和 SQLite 数据库旁的 `logs/diagnostic-YYYY-MM-DD.log` 同步接收后端日志，默认目录为 `data/logs/`。六个级别默认启用。首行为 `[HH:mm:ss] [级别] 内容`，续行缩进四个空格。可按 `runId=`、`step=` 或 `callId=` 查找模型提议、审批和工具执行。

文件按本地日期和 10 MiB 单卷上限轮转，最多保留 30 天、合计 200 MiB。升级时，当天已有的 JSON 日志完整移入编号卷。日志会遮蔽已识别的凭据，仍可能包含工作区代码、用户输入和工具结果。

## 运行测试

```sh
npm test
```

测试不需要 Git、启动开发服务器、监听端口、联网或配置模型 API 密钥。涉及工作区或数据库的用例使用临时目录；模型和下载请求使用测试替身。真实 Git 工作树与 HTTP 端到端流程不在这套自动化测试的覆盖范围内。

## 项目结构

```
src/client/           前端（React）
  ├─ main.tsx         浏览器入口
  ├─ App.tsx / api.ts / style.css
  └─ components/      PlanPanel、InputPanel、Editor、Graph、Inspector、SettingsPanel
src/server/           后端（Node/Express）
  ├─ index.ts / app.ts 启动与本地双工作流 HTTP 接口
  ├─ runs/            运行服务、需求讨论、任务执行、工作区与存储
  ├─ workflow/        图宿主、工具请求与 DeepSeek 客户端
  └─ config.ts        环境变量与项目根解析
src/shared/domain.ts  前后端共用模型
tests/                测试
docs/                 项目文档
.agents/
  ├─ notes/           项目 Agent 决策笔记
  └─ skills/          项目 Agent 技能
```

## 贡献

为本仓库贡献代码请参考 [CONTRIBUTING.md](CONTRIBUTING.md)

## 鸣谢

以下是本仓库引用的项目

- [write-notes-like-deepseek](https://github.com/czm15053/write-notes-like-deepseek)
- [skills](https://github.com/emilkowalski/skills)
