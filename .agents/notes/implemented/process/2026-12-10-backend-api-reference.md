# Agent Note: 拆分后端 API 参考

Status: implemented

## Problem

[后端设计](../../../../docs/backend/backend-design.md)同时维护模块职责、业务流程、存储恢复、权限边界，以及完整的 HTTP 接口表和 TypeScript 宿主契约。两类内容的读者和维护节奏不同：业务流程改动需要设计理由，接口字段和状态码则应与源码逐项对齐。混在一篇里，接口章节随实现增长，核对时容易漏掉未写入的接口或已过时的约束。

这次按源码核对后确认了实际偏差：新增的 `DELETE /api/tasks/:id` 没有进入接口表；`purpose: analysis-revision` 的问题被写成“只接受选项”，但实现和前端都接受自定义文本；工作区、图版本、交接和答复的若干状态码也没有写全。继续在正文里补丁式追加，会让“设计说明”和“接口契约”的边界更加模糊。

## Decision

[后端 API 参考](../../../../docs/backend/api.md)独占接口契约：§1 通用约定，§2 工作区与规格，§3 图版本，§4 运行与任务，§5 问答、审批与运行控制，§6 TypeScript 宿主 API。它只描述请求与响应、错误状态、字段来源和宿主公开行为；业务阶段、恢复规则与权限边界仍由[后端设计](../../../../docs/backend/backend-design.md)维护，API 文档用相对链接引用。

[后端设计](../../../../docs/backend/backend-design.md)保留“HTTP API 参考”和“TypeScript 宿主参考”两个指针章节，正文不再复制接口表。保留原标题是为了不破坏已有的 `#4-http-api-参考` 锚点和活动笔记中的章节引用；细节统一跳转到 API 参考。

接口以 `src/` 源码为准核对并修正：补齐删除任务路由及其级联行为，记录运行、图、任务列表与日志在删除后的差异；补全 `GET /workspaces/:id`、图版本查询、图版本保存、启动运行、答复、恢复和交接的状态码；补全运行详情与图的公开字段，包括 `currentAnalysisFlow`、控制节点的 `label`/`detail` 和 `instances` 的字段差异；修正分析修订问题接受自定义文本的事实。本轮不改变任何运行行为。

[文档总览](../../../../docs/README.md)、[前端 API 接入](../../../../docs/frontend/api-integration.md)和[项目核心工作流](../../../../docs/core-workflows.md)改为分别指向设计文档与 API 参考；活动笔记中的失效 §4/§5 引用同批更新。

## Alternatives considered

- **继续把接口表留在后端设计里，只做局部勘误** — 其最强理由是单篇文档最容易找到，读者不需要在两篇之间跳转；但设计与契约的维护目标不同，接口表仍会继续膨胀，且每次核对都要在长文中区分“规则”和“字段”，因此拆分。
- **复制一份 API 文档，原章节保持不动** — 其最强理由是对现有链接零影响、迁移风险最低；但同一契约存在两份副本后必然漂移，与本仓库文档规范要求的“一处一事实”冲突，因此不复制，只保留指针。
- **只拆 HTTP 接口，TypeScript 宿主契约留在后端设计** — 其最强理由是宿主属于内部实现，和架构说明更接近；但 `backend-design.md` 已把宿主契约列为该文档的参考职责，宿主示例和类型与 HTTP 契约同属“可调用接口”，拆一半会让 API 参考不完整，因此一并迁移。

## Consequences

- **收益**：接口契约有唯一维护入口，读者查询状态码和字段时不必在业务流程中筛选；设计文档回到模块、流程、存储与权限四个主题，两边可以用相对链接互相约束。
- **代价与已知上限**：文档间新增一层跳转，接口字段变化时必须同时判断是否影响设计文档的业务规则；保留两个指针章节意味着 `backend-design.md` 不再是单篇自包含。若接口再次被写回设计文档，或活动笔记重新出现失效的 §4/§5 细节引用，需要重访这次拆分。

## Verification

- `docs/backend/api.md` 的接口表逐项对应 [`src/server/app.ts`](../../../../src/server/app.ts) 中的 20 个 `/api` 路由，并覆盖未知接口的 `404` 回退；额外行为以 [`run-service.ts`](../../../../src/server/application/run-service.ts)、[`workspace-catalog.ts`](../../../../src/server/application/workspace-catalog.ts) 和 [`host.ts`](../../../../src/server/workflow/host.ts) 为准核对。
- `docs/README.md`、`docs/frontend/api-integration.md`、`docs/core-workflows.md` 与活动笔记的相对链接均指向 `docs/backend/api.md` 的现有章节；`backend-design.md` 只保留 §4、§5 的指针。
- 仓库根运行 `npm test` 与 `npx tsc --noEmit`，确认文档改动未伴随代码或类型变化；笔记树、格式与归档校验脚本通过。