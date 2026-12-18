# Agent Note: 构建前只运行 TypeScript 类型检查

Status: implemented

## Problem

工作区依赖检查脚本删除后，根检查命令仍调用该文件。即使类型检查通过，生产构建也会在启动 Vite 前中断。

## Decision

[根脚本](../../../../package.json)保留 `npm run check` 入口，仅执行 `tsc --noEmit`。生产构建沿用该入口。包之间允许的依赖关系仍由[架构与包分工](../../../../docs/development/architecture.md#4-包分工与源码依赖)定义。

## Alternatives considered

恢复检查脚本能自动拦截越界导入，但需要在脚本中另行维护一份包依赖清单。保留删除决定，避免两份清单分别更新。

## Consequences

类型错误仍会阻止构建。即使类型检查通过，跨包导入也可能违反架构约束，审查依赖变更时需对照包分工表。若反复漏检越界导入，再评估自动检查。

## Verification

运行 `npm run build`，确认类型检查通过后进入 Vite 构建并生成生产文件。
