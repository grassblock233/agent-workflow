# Agent Note: docs/ 文档规范

Status: implemented

## Problem

`docs/` 曾按 `proposed/`、`implemented/`、`rejected/` 组织，重构为总览加两篇设计文档后没有成文的文档规则。事实归属、写作方式和长度只靠口头约定，新增内容容易重复既有规则，或把日期、状态和验证流水写进正文；不立规范，后续 Agent 会各自发明文档结构。

## Decision

[`docs/AGENTS.md`](../../../../docs/AGENTS.md) 规定 `docs/` 的文档分类、写作规则和审查清单；[文档总览](../../../../docs/README.md)登记各篇参考的用途和边界。[后端设计](../../../../docs/backend/backend-design.md)维护后端模块、流程、存储与权限边界，[后端 API 参考](../../../../docs/backend/api.md)维护 HTTP 与宿主接口契约。

各篇文档的用途与边界由 `docs/README.md` 登记；文档与代码冲突时按 `docs/AGENTS.md` 以实际代码为准。决定的流转记录归 `.agents/notes/`，格式与状态沿用 [`write-notes-like-deepseek`](../../../skills/write-notes-like-deepseek/SKILL.md)。

规范只写 `docs/` 子树规则，不复述根文件的仓库级规则；正文用中文，描述当前状态。日期、状态行和具体验证结果不进入参考文档，也不引入本仓库没有的脚本门禁、i18n 配对或生成区机制。

## Alternatives considered

- **照搬 DSH 的 `docs/AGENTS.md` 全文** — 其最强理由是经过实践验证、覆盖完整；但其中的生成区、i18n 配对与 `type-equiv` 依赖本仓库不存在的脚本和双语流程，照搬会把不存在的门禁写成规则，因此按六类规则裁剪后落地。
- **把规范并入 `docs/README.md`** — 其最强理由是只维护一个文件、容易找到；但索引与规则同文会让总览同时承担两种职责，违背一处一事实，因此拆为子树 `AGENTS.md` 并互相链接。
- **只写软约定、不设长度护栏** — 小仓库限制字数的收益较低，但历史与验证记录容易挤占正文。初版曾用字符上限约束规范和总览；现行规范通过内容边界和审查清单控制篇幅。

## Consequences

- **收益**：文档改动有统一的事实归属、写作规则和审查入口；新增内容不会再次散落到生命周期目录。
- **代价与已知上限**：规则由审查执行，没有脚本门禁。拆分或合并参考文档时需同步总览，并修复仍指向旧路径的链接。
- **重访信号**：文档再次出现重复规则、状态标注或历史段落增长，或同类问题反复漏检时，增加可执行检查或收紧规则。

## Verification

- 从仓库根运行 `.agents/skills/write-notes-like-deepseek/scripts/` 下的 `verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts`，本笔记通过结构与格式检查。
- `docs/AGENTS.md` 的相对链接解析到 `docs/` 文件、根 `AGENTS.md` 与该技能；根 `AGENTS.md` 与 `docs/README.md` 均可到达规范。
