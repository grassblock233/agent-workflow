# 贡献指南

## 环境配置

编写代码前，请先本地配置 Nodejs 环境，本项目需要 Node.js 22.13 以上版本，推荐使用 24

Windows 环境可前往 [nodejs.org](https://nodejs.org/zh-cn/download) 下载 msi 安装包，安装过程中请注意需将 nodejs 添加到环境变量

Linux 和 MacOS 环境请参考 [nodejs.org](https://nodejs.org/zh-cn/download)，使用命令行安装 nvm ，再通过 nvm 安装 nodejs

配置完成 nodejs 后请先运行 `npm install -g typescript` ，全局安装 TypeScript 编译器

## 拉取仓库到本地

编写代码前请先使用 Github 的 fork 功能，转到 fork 后的仓库，使用 `git clone` 将新仓库下载到本地

> [!NOTE]
> 后续在编写代码前，使用 Sync fork 同步上游仓库，再将更改使用 `git pull` 同步到本地，避免不必要的代码冲突

## 安装依赖

在命令行中使用 `cd` 命令，将工作目录切换到本仓库的目录，再运行 `npm install` 安装依赖

## 编写代码时

AI Agent 应当会自动将 `AGENTS.md` 自动注入上下文，该文档会指导 Agent 去读取相关的 SKILL 、指导 Agent 编写和维护相关的文档

> [!NOTE]
> 文档应当是在编码的过程中形成的，而不是后面补写的

## 提交代码前

贡献代码前，请先检查你的代码是否能通过项目中的单元测试，使用 `npm run test` 运行测试，检查所有测试是否通过。你也需要使用 `npm run dev` 启动开发服务器，检查 WebUI 中的功能是否全部正常

> [!NOTE]
> 在启动开发服务器前，请先配置环境变量，请参见 [README](README.md)

## 提交并贡献代码

提交代码时，你需要编写 commit message ，请参考以下的规范，编写清晰的 commit message 。

格式如下：

```
type(scope) : subject
```

1. type（必须）: commit 的类别，只允许使用下面几个标识：

```
feat: 新功能
fix: 修复bug
docs: 文档变更
style: 代码格式改变或仓库目录结构改变
refactor: 某个已有功能重构
perf: 性能优化
test: 测试相关的更改
build: 改变了编译构建的工具链
revert: 撤销上一次的 commit
chore: 构建过程或辅助工具的变动
```

2. scope（可选） : 用于说明 commit 影响的范围，比如更改了前端/后端等

3. subject（必须） : commit 的简短描述

本地提交代码后，你需要使用 `git push` 将代码同步到 Github 的仓库，完成后点击 Contribute 按钮，为本仓库提交一个 Pull Request ， Pull Request 的标题请参照上述 commit message 的规范，编写一个清晰简洁的标题
