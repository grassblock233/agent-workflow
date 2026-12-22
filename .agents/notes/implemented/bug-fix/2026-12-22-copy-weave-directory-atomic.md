# Agent Note: 复制 .weave 目录时先整体检查目标，避免留下不完整副本

Status: implemented

## Problem

`copyWeaveDirectory` 直接调用 `cpSync(source, target, { recursive: true, errorOnExist: true })`。当目标目录已存在但只有部分文件（例如已有旧的 `project.json`）时，`cpSync` 会先按遍历顺序复制其余条目（如 `workflows/`）再在遇到已存在文件时抛出 `EEXIST`。结果是复制失败后目标目录里残留了部分复制内容，破坏「拒绝覆盖已有目标」的原子性；调用方（工程模板复制、目录迁移）在失败路径上会把不完整目录误当成干净状态。

## Decision

[project-files](../../../../packages/projects/src/project-files.ts) 的 `copyWeaveDirectory` 在调用 `cpSync` 之前先用 `existsPath(target)` 检查目标是否存在（`lstatSync`，符号链接也视为已存在）。目标已存在——即使是空目录——直接抛出带 `EEXIST` 错误码的异常，不进入复制；目标不存在时才执行 `cpSync`。这样复制失败不会改动目标，源目录也保持不变。

## Alternatives considered

- 复制后失败再回滚删除目标：需要记录已复制的条目并在异常路径清理，容易漏删或误删调用方预置的内容；前置检查更简单且无副作用。
- 只用 `cpSync` 的 `errorOnExist`：这正是原实现，已在问题描述中证明会留下部分副本。
- 复制到临时目录再原子 `rename`：能同时覆盖「目标不存在」和并发场景，但会改变符号链接与时间戳语义，且调用方场景里目标不存在是常态，收益不足以抵消复杂度。

## Consequences

- **收益**：复制失败时目标与源目录都保持原样，不再产生半成品 `.weave` 目录；`copyWeaveDirectory` 的失败语义从「部分复制后报错」变为「要么完整成功、要么完全不动」。
- **代价与已知上限**：目标是否存在与 `cpSync` 之间存在检查-使用窗口，理论上仍有并发竞态；但当前所有调用方都是单进程同步路径，不构成实际问题。若未来出现并发复制需求，需回到「临时目录 + rename」方案。

## Verification

`packages/projects/tests/project-files.test.ts` 的「copyWeaveDirectory 复制 .weave 内容且不覆盖已有目标」覆盖已占用目标与空目标两种拒绝场景，并断言失败后目标内容不变、不新增 `workflows/`。
