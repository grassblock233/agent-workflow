# AGENTS.md — Weave 包维护约定

本文件补充[仓库约定](../AGENTS.md)，适用于 `packages/`。先从[包索引](README.md)定位职责，再读目标包的 README 和相关测试。

## 包边界

- 跨包只从 `package.json` 的 `exports` 导入。变更依赖时核对[源码依赖表](../docs/development/architecture.md#4-包分工与源码依赖)和包清单，使用仓库根锁文件。
- Client 通过 `import type` 引用 `@weave/core/public`，图校验复用 `@weave/workflow/graph`。服务端资源绑定与持久化留在 Core 及其适配器中。
- 通用依赖调度放在 Workflow。议题推进、计划校验、审查退回等业务规则放在 Workflow Modules。新增节点前先核对[节点选择规则](../docs/development/architecture.md#2-如何选择节点)。
- Agent Node 管理实例调用与上下文。通用工具执行器负责授权、批次与等待，具体工具通过工厂接收宿主能力。涉及权限时，在执行路径核对授权，并覆盖越权调用，不能只靠隐藏界面入口或过滤提示词。

## 验证与同步

- 包内测试放在 `packages/<包名>/tests/*.test.ts`，跨包运行与恢复场景放在 [tests/integration](../tests/integration/)。从仓库根目录执行 `npm run check` 和 `npm test`。涉及工作台交互时按[测试策略](../docs/development/testing.md#1-测试分层)核对浏览器场景。
- 公开行为变化时，按[包 README 的内容](README.md#包-readme-的内容)和[文档同步流程](../docs/AGENTS.md#随代码同步)更新对应说明、示例和决策笔记。增删或改名时同步包索引、源码依赖表及受影响的链接。
