# Agent Note: 独立审查验证命令改用实验前缀，兼容 Node 22

Status: implemented

## Problem

独立审查的验证命令固定为 `node --permission --allow-fs-read=. --test --test-isolation=none <file>`。`--test-isolation` 是 Node 23 之后才从 `--experimental-test-isolation` 重命名的选项（旧名作为别名保留），而项目 `engines` 声明支持 Node `>=22.13`、README 推荐 22.13 起。在 Node 22.x 上该命令直接报 `node: bad option: --test-isolation=none`，导致「软件开发」团队的独立审查环节无法运行候选测试文件，`G01–G06` 验收场景在 Node 22 下失败。

## Decision

[team/stages](../../../../packages/workflow-modules/src/team/stages.ts) 的 `verificationCommand` 改用 `--experimental-test-isolation=none`。该拼写在 Node 22.3+ 是原生选项，在 Node 23/24 作为 `--test-isolation` 的别名继续有效，因此对项目声明支持的 Node 版本区间都成立。`reviewCommand` 的前缀匹配、[review-command 测试](../../../../packages/workflow-modules/tests/review-command.test.ts)、[两轮验收测试](../../../../tests/integration/two-rounds.test.ts) 与 [模块文档](../../../../docs/backend/modules.md) 同步更新为同一前缀。

## Alternatives considered

- 保持 `--test-isolation=none` 并要求 Node 24：与 `engines >=22.13` 的声明冲突，Node 22 用户无法使用独立审查。
- 按运行环境探测 Node 版本再拼接前缀：能同时支持未来移除实验别名的版本，但当前目标区间内 `--experimental-test-isolation` 都可用，探测逻辑的复杂度与测试面不划算。
- 去掉 `--test-isolation=none` 直接跑测试：会退化为默认的进程隔离，多文件候选测试的状态无法共享，违背「在候选目录内跑单个前台测试文件」的验证语义。

## Consequences

- **收益**：独立审查的候选测试命令在 Node 22.13 到 Node 24 都能执行，`G01–G06` 验收场景在声明支持的版本区间内恢复通过。
- **代价与已知上限**：依赖 `--experimental-test-isolation` 在未来的 Node 大版本仍保留别名；当 Node 按计划在某个 semver-major 移除该别名时，需要再次调整前缀。验证命令本身仍是白名单式的前台单文件约束，本次只改选项拼写，不改校验边界。

## Verification

`node --permission --allow-fs-read=. --test --experimental-test-isolation=none <test.cjs>` 在 Node 22.22 实测可执行。`packages/workflow-modules/tests/review-command.test.ts` 校验前缀匹配，`tests/integration/two-rounds.test.ts` 的 `G01–G06` 两轮验收覆盖实际执行该命令的路径。
