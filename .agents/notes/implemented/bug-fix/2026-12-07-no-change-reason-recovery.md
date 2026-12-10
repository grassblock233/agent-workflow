# Agent Note: 执行任务补齐无变更说明

Status: implemented

## Problem

只读验收可以留下真实检查记录而不改变工作树。执行任务原先要求无变更时附上 `noChangeReason`，但回复示例只列 `summary` 和 `checks`。审查者按示例回复并把理由写进摘要时，运行在提交检查处失败。

## Decision

执行提示分别展示有变更和无变更的完整 JSON。提交与任务基线一致、有已记录的检查、且理由缺失或无效时，`noChangeReason` 作为字段错误进入统一最终回复修复：只追加一次无工具的 JSON 请求，以原任务、结论和已有检查记录为输入，只接收非空 `noChangeReason`。该请求沿用统一输出额度和取消信号。修复使用 `repair/<step>` 检查点；进程重启遇到结果未知时停止，避免再次请求。

`noChangeReason` 由[统一字段契约恢复](2026-12-06-agent-output-reliability-and-concision.md)处理；[运行服务](../../../../src/server/application/run-service.ts)只为旧的 `no-change-reason` 意图保留识别，避免重发结果未知的历史请求。

## Alternatives considered

- 只修示例，改动小且没有额外模型调用。模型偶尔仍会漏字段，有既存证据的任务仍可能整轮失败。
- 直接使用 `summary` 作为理由，可省去修复调用。摘要可能只报告检查结论，无法表达为何无需修改或指出证据。

## Consequences

已有证据可用于补齐漏填字段，无需重做工具操作或审批。补齐增加一次模型请求，仍缺字段则明确失败。有变更的任务走原有路径，验收结论和实测要求仍由现有工作流核对。集成测试覆盖补齐成功、补齐仍无效和缺少检查记录。
