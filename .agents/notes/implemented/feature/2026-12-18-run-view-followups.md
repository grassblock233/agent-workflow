# Agent Note: 收尾统一工作台的文件历史交付、轨迹分页与项目轨迹

Status: implemented

## Problem

任务 11 收尾时保留了历史运行与轨迹展示的限制：只存在于 `.weave/runs` 的项目历史运行在交付页会因仓库加载器只查 SQLite 而报 `RUN_NOT_FOUND`；运行日志固定按首页 500 条截断，超过后无法继续查看；讨论中的工具展开仍调用全局 `/runs/:id/trace`，文件历史运行读不到。任务 12 的交付与验收要求把历史运行的文件、差异、下载与确认应用保留下来，并让上述路径在工程上下文中一致可用。局部重跑及其弹窗目标切换已随统一画布退出，相关取舍见[统一画布和运行时隔离](../architecture/2026-12-19-unified-workbench.md)。

## Decision

本文涉及的运行前置条件与 Git 入口以[共享工作区决策](../architecture/2026-12-26-shared-workspace.md)为准。其余约束继续适用。

受审文件读取不依赖 SSE。文件历史直接读取仓库接口，实时运行断线时暂停刷新。导出重试仍要求运行在本机数据库中且连接正常。

- **文件历史交付回退**：[Projects.readRunAnywhere](../../../../packages/projects/src/projects.ts)按运行 ID 遍历本机已知工作区，读取 `.weave/runs/<runId>.json`，并以工程目录清单为外部事实来源校验 `manifest.id`、工作区 ID、文件 `id/projectId` 与快照 `workspaceId`；缺失、失效、解析失败或伪造的跨工程文件被忽略。[Service](../../../../packages/core/src/service.ts) 构造仓库加载器时先查 SQLite，查不到再惰性回退到该查找；只有仓库/交付读取与应用使用回退，运行快照、控制、交互回答与恢复仍要求 SQLite 记录，避免文件历史运行被误认为可控制。
- **轨迹增量分页**：[useRunTrace](../../../../packages/client/src/run/useRunTrace.ts)改为按游标分页：首次取 100 条，`loadMore` 用服务端 `next` 作为 `after` 追加下一页，单页不超过服务端上限 500，直到 `more=false`；手动刷新、筛选变化与切换运行重置到第一页；实时刷新只重载已加载窗口并按 ID 去重，避免每次快照更新丢失分页进度。加载更多失败保留已加载记录并显示错误，页脚显示已加载数量与剩余状态。
- 讨论组件通过必填的 `fetchTrace` 回调读取工程轨迹，文件历史与实时运行共用同一路径。
- **工作区授权设置**单独记录在[工程设置授权](2026-12-18-workspace-grants-settings.md)，与上述统一工作台收尾互不依赖。

## Alternatives considered

- 为文件历史运行把快照重新导入 SQLite：能复用现有控制/交付逻辑，但会在用户本机产生新的运行记录和版本，改变“历史只读”的边界；改为只让仓库加载器读取运行文件。
- 扫描整个磁盘或信任运行文件中的工程 ID：能覆盖更多目录，但路径遍历成本高且容易被伪造的工程归属误导；改为只检查本机已知工作区，并以目录清单校验。
- 为交付文件新增项目路由前缀：语义清楚，但客户端交付组件、旧运行页与测试都会分叉；改为在仓库加载器处回退，沿用既有全局交付路由。
- 把 500 条上限直接放大并用一次请求取回：服务端单页仍限 500 且大结果解析/渲染成本高；改为游标分页与显式“加载更多”，保留当前已加载内容。
- 为讨论工具另写项目轨迹组件：会复制讨论渲染、草稿与局部工具状态；改为注入工程取数函数。

## Consequences

文件历史运行的交付读取只在“本机仍保留该工程工作区记录、目录与清单可校验、快照包含受审交付”时工作；工程未打开、目录移动、工作区失效或缺少基线时按既有错误处理，应用仍要求当前分支、HEAD、干净工作区和快进条件满足。回退不会让文件历史运行获得暂停、继续、回答或删除等控制能力。轨迹分页仍受服务端单页 500 条限制，但可继续加载全部；实时刷新重载已加载窗口而不是全部历史，手动刷新才回到第一页。讨论工具仅“按需展开”走项目轨迹，讨论正文与实时片段仍来自快照/事件流。独立运行页与局部重跑已退出，当前交互与只读历史边界见[统一画布和运行时隔离](../architecture/2026-12-19-unified-workbench.md)。

## Testing

file-delivery.test.ts（原 `tests/integration/file-delivery.test.ts`）覆盖 `readRunAnywhere` 对伪造/跨工程/失效路径的拒绝，以及无 DB 记录的历史运行经交付路由读取差异、文件、下载、预览并按确认应用；[acceptance.test.ts](../../../../tests/integration/acceptance.test.ts)覆盖双工程隔离、无模型/无 Git 文本流程迁移重跑、模板工程资源与项目级等待恢复。[runLogic.test.ts](../../../../packages/client/tests/runLogic.test.ts)覆盖轨迹级别、分页与刷新窗口合并；[runView.test.ts](../../../../packages/client/tests/runView.test.ts)覆盖过程分组与检查器；[projectSettings.test.ts](../../../../packages/client/tests/projectSettings.test.ts)覆盖授权设置字段。

根运行的启动条件和隐式交接规则以[根运行启动检查](../architecture/2026-12-19-root-run-admission.md)为准。
