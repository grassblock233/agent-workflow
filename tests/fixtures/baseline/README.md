# 基线恢复样本

本目录保存由基线提交 e59dfbb 的当前实现生成并冻结的恢复样本，供拆包后的各阶段做同机恢复、只读历史读取、旧版命令回执重放和丢通知恢复的跨版本演练。它不是生产数据，也不参与正常运行；测试只复制样本到临时目录，不修改冻结文件。样本元数据以 [metadata.json](metadata.json) 为准，恢复断言见 [baseline-recovery.test.ts](../../integration/baseline-recovery.test.ts)。

## 1. 生成环境与验证记录

- 基线提交：`e59dfbbf5944a9f6ee9a1b4b97fba1eee63d6345`（生成脚本会校验 `HEAD` 与此一致）。
- 环境：Linux，Node.js `v24.24.0`，npm `11.21.3`；SQLite 由 `node:sqlite` 提供。
- 生成样本前在基线运行 `npm test`：277 项通过，0 失败（固定模型响应、临时目录）。
- 样本生成并冻结后：

```bash
cd /home/grass/Desktop/agent-workflow
node --import tsx --test tests/integration/baseline-recovery.test.ts
npm run check
```

- `baseline-recovery.test.ts`：5 项通过，0 失败（其中 4 项恢复验收，1 项元数据自洽）。
- `npm run check`：退出码 0。执行时工作区已包含 P1 的进行中改动；P2–P5 完成后仍需在对应阶段复跑本测试与检查。

## 2. 样本内容

工程由 `projects.create({name: '基线恢复工程', path, templateId: 'blank'})` 创建，工程 ID 为 `649752db-5f3d-4e81-9ec1-8298c6097830`。样本不包含凭据：`credentials.json` 为空，生成时未调用 `setCredential`，`defaults` 未提供 `key`；模型全部由 [model.ts](../model.ts) 的固定响应提供。

| 类别 | ID / 版本 | 说明 |
| --- | --- | --- |
| 工程角色 | `reviewer` v1、v2 | 两版均保存。等待运行固定 v1；v2 为当前最新版，续跑请求仍使用 v1 系统提示词。 |
| 工程模块 | `draft` v1 | 入口 `task` → 模板 `草稿：{{task}}` → 出口 `text`。 |
| 工程工作流 | `main` v1、`confirm` v1 | `confirm` 依次调用工程模块与 `reviewer` v1，未固定模块版本时取最新。 |
| 全局角色 | `baseline-writer` v1 | 仅用于旧路由启动的已完成运行；工具为 `write_file`。 |
| 全局工作流 | `baseline-summary` v1 | 入口 `task` → `baseline-writer` → 出口 `text`，供旧版 `POST /runs` 启动。 |
| 工程文件 | `note.txt`（18 B） | 已完成运行通过 `write_file` 写入内容“标题整理完成”。 |

### 2.1 运行与待办

| 项目 | 已完成运行 | 等待运行 |
| --- | --- | --- |
| 运行 ID | `2de1a4e4-458b-43cc-a608-ee3b91c0e8a9` | `7b5917af-eb03-495e-b009-07251ab944c9` |
| 启动方式 | 旧版 `POST /runs`（带幂等键，见 §2.2） | `startProject`（工程路由） |
| 状态 | `completed` | `waiting` |
| 工作流 | `baseline-summary` v1 | `confirm` v1 |
| 版本 / 事件高水位 | 18 / 18 | 17 / 17 |
| 摘要输入（startInputs） | `{"task":"把标题整理成一行"}` | `{"task":"确认后继续"}` |
| 标题 | 基线已完成运行 | 基线等待运行 |
| 结果 | 输出 `{"text":"整理完成"}`；文件操作 `df4d8935-77c4-445f-b828-26a4024385c4` 为 `confirmed`，版本 2；`note.txt` 已写入 | 待办 `22a5f465-79a0-4393-953a-763a6e284715`，`kind=business`，`status=Pending`，修订号 `1` |
| 待办问题 | — | 问题 ID `c01f5a17-56a3-4991-9b07-ce4cf6c50155`，文本“请确认是否继续？”，类型 `text` |
| 事件序列 | `run.created` … `run.completed`，共 18 条，类型见 metadata | `run.created` … `run.waiting`，共 17 条，类型见 metadata |

等待运行启动时 `reviewer` 最新版为 v2，图中固定 `{template: "reviewer", version: 1}`，因此 `job.catalog` 保留 v1/v2 两版而节点使用 v1。干净副本上的还原期望：恢复后仍为 `waiting`、版本 17、高水位 17、待办修订号 1；按修订号 1 提交回答“继续执行”后只调用一次模型（续跑响应 `answer("已按确认完成", finish_task)`），终态 `completed`、输出 `{"text":"已按确认完成"}`。

### 2.2 旧版命令回执

已完成运行通过旧命令边界启动，回执同时记录在 SQLite `receipts` 与 metadata 中。

| 字段 | 值 |
| --- | --- |
| subject / command | `local` / `POST runs` |
| target | `649752db-5f3d-4e81-9ec1-8298c6097830`（工程 ID，`body.workspaceId`） |
| 命令键 | `baseline-start-completed-v1` |
| 请求载荷 | `{"workflowId":"baseline-summary","workspaceId":"649752db-5f3d-4e81-9ec1-8298c6097830","version":1,"inputs":{"task":"把标题整理成一行"},"title":"基线已完成运行"}` |
| 旧回执 | 启动瞬间的摘要：`runId` 为已完成运行 ID，`status: "running"`、`version: 1`、`lastEventSeq: 1`；完整 JSON 见 `metadata.commandReceipt.reply` |

重放要求：用原键与原载荷再次请求旧路由 `POST /runs`，返回上述旧回执（不是当前 `completed` 状态），运行总数保持 2；同键换载荷返回 409 `IDEMPOTENCY_CONFLICT`。

### 2.3 丢通知副本

`lost-notification/` 在干净状态上恢复服务，先提交正式回答“继续执行”，随后在调度通知执行前关闭服务；回答已落库，续跑尚未发生。

| 字段 | 值 |
| --- | --- |
| 运行 ID / 待办 ID | `7b5917af-eb03-495e-b009-07251ab944c9` / `22a5f465-79a0-4393-953a-763a6e284715` |
| 落库状态 | `run.status = running`、`db` 行状态 `running`；待办 `Answered`、修订号 `2` |
| 版本 / 事件高水位 | 19 / 19 |
| 回答落库新增事件 | `seq 18 node.ready`、`seq 19 interaction.answered` |
| 续跑前的模型调用 | 0 次（副本生成后仅持久化了回答） |

恢复期望：`recover()` 后自动续跑一次，终态 `completed`、输出 `{"text":"已按确认完成"}`，待办变为 `Consumed`、修订号 `3`，`interaction.answered` 仍只有 1 条，模型调用 1 次；再次关闭并用新进程恢复不得再调用模型或追加消费事件。已完成运行在此副本中同样保持版本 18、高水位 18。

## 3. 文件清单与体积

两个副本的工程文件与状态目录相同，仅等待运行的镜像、数据库与元数据中的丢通知状态不同。

| 路径（相对本目录） | clean | lost-notification | 说明 |
| --- | --- | --- | --- |
| `project/.weave/project.json` | 303 B | 303 B | 工程清单，ID 与模板均为基线值 |
| `project/.weave/agents/reviewer.json` | 727 B | 727 B | 角色 v1、v2 |
| `project/.weave/modules/draft.json` | 1,466 B | 1,466 B | 工程模块 |
| `project/.weave/workflows/main.json` | 1,040 B | 1,040 B | 空白模板默认流程 |
| `project/.weave/workflows/confirm.json` | 1,868 B | 1,868 B | 等待运行使用的工程流程 |
| `project/.weave/runs/2de1a4e4-….json` | 10,408 B | 10,408 B | 已完成运行镜像（summary + 完整 job 快照） |
| `project/.weave/runs/7b5917af-….json` | 12,751 B | 12,826 B | 等待运行镜像；丢通知副本多了回答后的检查点 |
| `project/note.txt` | 18 B | 18 B | 已完成运行的写入结果 |
| `state.db` | 98,304 B | 98,304 B | SQLite（WAL 模式，无 `-wal`/`-shm` 残留）；含资源、运行、事件、回执 |
| `stateDir/recent.json` | 226 B | 226 B | 最近工程记录 |
| `stateDir/credentials.json` | 53 B | 53 B | 空凭据表 |
| `metadata.json` | 11,389 B | — | 样本元数据与文件清单 |
| `generate.mjs` | 16,678 B | — | 基线生成脚本（仅复现用） |
| `relocate.ts` | 4,138 B | — | 临时目录路径重写辅助（测试与生成共用） |

- 上述样本与脚本合计 286,608 B；加上本 README（14,390 B）后目录总计 300,998 B（约 294 KiB）。单个 `state.db` 为 96 KiB。
- 没有 `node_modules`、日志、凭据、真实工程内容或真实模型响应；`note.txt` 与角色提示词均为合成文本。
- `state.db` 为二进制 SQLite；生成与重写后执行 `VACUUM`，避免旧页残留生成期临时路径。`metadata.json` 的 `inventory` 记录各文件字节数。

## 4. 绝对路径与临时目录复制

样本中工程工作区路径统一写为占位根 `/tmp/weave-baseline-fixture`：SQLite 的 `resources`（workspaces）、`runs`（快照中的 catalog、操作与轨迹路径）、运行镜像 JSON 和 `stateDir/recent.json` 都使用该前缀，其他字段（ID、时间、事件序号、回执摘要）保持生成时的原值。

测试复制时的处理：

1. 把 `clean/` 或 `lost-notification/` 的 `project/`、`stateDir/`、`state.db` 复制到 `mkdtemp` 目录。
2. 只重写占位根前缀：对工程 `.weave/` 与 `stateDir/` 下的 JSON 文件递归替换字符串；对 SQLite 的 JSON 列（`resources.body`、`runs.summary`、`runs.snapshot`、`events.payload`、`receipts.reply`）解析后递归替换再写回，随后 `VACUUM`。不改表结构、行数、事件序号、时间戳、回执摘要或命令键；回执摘要只依赖原始请求体，不受路径影响。
3. 只复制 `clean/project/` 时使用全新空数据库与空状态目录，并从副本里的 `.weave` 镜像读取历史；镜像中的工作区路径同样重写到临时工程目录。

冻结文件本身不被修改；测试结束后临时目录被删除。生成的样本与测试不依赖本机真实工程目录。

## 5. 恢复测试覆盖

[baseline-recovery.test.ts](../../integration/baseline-recovery.test.ts) 使用 `metadata.json` 中的 ID、修订号、高水位与键，不硬编码随机标识。

| 用例 | 覆盖点 |
| --- | --- |
| 干净副本恢复 | 等待运行按原修订号回答并继续；过期修订号报 `INTERACTION_CONFLICT` 且不消费；模型调用恰为 1 次且请求保留 v1 提示词、包含回答文本；已完成运行的版本、高水位、事件序列、`note.txt` 与文件操作不变；旧高水位 17 重连 SSE 只收到连续的 18–31；再次重启不重复消费、无模型调用。 |
| 旧版命令回执 | 原键原载荷重放返回启动时的旧回执（`running`、版本 1），运行总数仍为 2；同键换载荷返回 409；另一工程看不到本工程的数据库运行，读取、轨迹与删除均返回 `RUN_NOT_FOUND`，数据库记录与镜像保持完整。 |
| 空数据库只读历史 | 只复制工程目录并打开：列表与快照 `live:false`，已完成运行读取输出与轨迹，轨迹支持节点过滤与分页；等待镜像仍为 `waiting`、待办修订号 1；`recover()` 与 `idle()` 不把镜像恢复成运行（`db.runs()` 为 0），旧路由 `GET /runs/:id`、`/events` 返回 404，回答命令返回 `INTERACTION_NOT_FOUND`；同 ID 的其他工程返回 `RUN_NOT_FOUND` 且镜像不被删除。 |
| 丢通知副本 | 恢复前核对 `running`/`Answered`/修订号 2 与事件 18–19；恢复后只续跑一次（模型 1 次、`Consumed`、修订号 3、事件连续、`interaction.answered` 仅 1 条）；已完成运行不变；再次重启无模型调用、无新增消费。 |
| 元数据自洽 | 基线提交、占位根、运行/回执/待办/高水位引用一致；冻结文件只含占位根，不含生成期临时路径。 |

错误码、回执、快照与轨迹的原始 JSON 保存在 `metadata.json`、`state.db` 与 `.weave/runs/*.json` 中，未做 ID/时间归一化；测试按字段比较这些冻结值。SSE 帧不单独冻结，由当前服务按冻结的事件表与序列从基线高水位重放，测试断言帧序号连续。

## 6. 复现方式

样本必须由基线实现生成。仅在基线提交 `e59dfbb` 上、从仓库根目录执行：

```bash
node --import tsx tests/fixtures/baseline/generate.mjs
```

- 脚本会创建临时目录、固定模型响应的 `Service`、临时 SQLite 与状态目录；正常关闭后复制两份副本，并把占位根写回。它先冻结干净副本，再在同一进程外恢复、提交回答并立即关服，冻结丢通知副本，最后写入 `metadata.json`。
- 脚本在 `HEAD` 不是基线提交时拒绝覆盖；`--force` 只用于有意重新建立基线。重新运行会改变随机的工程/运行/待办 ID，并覆盖已冻结文件与 metadata，因此正常开发与后续阶段不要重跑。
- `generate.mjs` 是普通 `.mjs`，不进入 `tsc` 与 `npm test` 的发现范围，避免后续包拆分要求其持续编译；`relocate.ts` 仅依赖 Node 内置模块，由测试和生成脚本共用。
- 生成时未传入 `templates` 选项，因此不需要业务模块处理器或真实供应商；工程模板使用仓库自带的 `templates/projects/blank.json`。

## 7. 边界与风险

- **未包含受审交付**：样本没有 `task-execution` 模块、Git 仓库或交付文件，[10 验证矩阵](../../../docs/development/testing.md) 中“新建空库后检查交付核验”的交付分支不在此样本覆盖范围内，由现有 `file-delivery.test.ts`、`git.test.ts` 与浏览器 `business.ts` 覆盖。空库用例覆盖了 `live:false`、轨迹过滤、不能恢复调度与跨工程负例。
- **路径重写仅用于测试复制**：它是对已知占位根的字符串替换，不是格式迁移；若后续阶段改动运行快照或 SQLite 的路径字段位置，`relocate.ts` 的 JSON 递归仍能处理任何 JSON 字符串，但不会处理新增的非 JSON 文本列或二进制列，需要同步扩展。当前只在 Linux 实测；`relocate.ts` 会把占位根前缀映射到当前平台分隔符，Windows/macOS 未在本机运行验证。
- **负例依赖工程 API**：跨工程用例通过 `service.projects.create({templateId: 'blank'})` 创建对照工程，依赖 P2 保留的 `Projects.create` 与自带空白模板；若该入口或模板查找方式变化，需要调整测试辅助函数而非样本数据。
- **依赖注入模型**：恢复后的继续与丢通知续跑都通过 `options.client` 注入固定响应；测试不访问网络、不使用真实凭据。真实供应商兼容性不在本样本覆盖范围内。
- **样本只代表基线检查点格式**：格式版本仍为基线的 `weave/1;engine/1;agent/1;tool/1;presenters/lines-v1,search-v1,shell-v1`。后续阶段若改变检查点格式，应按跨版本演练要求先在本样本上验证旧格式仍可读，再更新样本或显式迁移；不要直接重生成来掩盖兼容性问题。
- **随机 ID 与时间**：`metadata.json` 与冻结文件中的 ID、时间戳为生成时值；跨版本比较应保持引用关系，不应期待重新生成得到相同 ID。测试只断言元数据记录的标识与固定语义文本。
