---
description: "搜索和读取文件，在工作目录内写入文件并应用文本补丁。"
kind: "package-reference"
---

# @weave/tool-file

## 概述

本包为 Agent 和独立工作流节点提供文本读取、路径查找、内容搜索、完整写入和上下文补丁。所有操作都检查实际路径。[工具执行器](../tool/README.md)控制本次派发与审批，[Runtime](../runtime/README.md)核对工作区权限并传入 [Core](../core/README.md) 创建的共享写入协调器。目录限制不适用于[本机 Shell](../tool-shell/README.md)。

## 目录

- [文件工具](#文件工具)
- [目录授权](#目录授权)
- [搜索文件](#搜索文件)
- [读取文件](#读取文件)
- [写入与补丁](#写入与补丁)
- [并发写入与恢复](#并发写入与恢复)
- [开发与验证](#开发与验证)

## 文件工具

`createFileTools(access, locks = sharedWrites, mode = 'agent')` 返回五个工具，调用方可只绑定需要的名称。以下示例只提供查找和读取能力，并把工作目录设为只读。

```ts
import { Registry, batch, dispatch } from '@weave/tool';
import { createFileTools } from '@weave/tool-file';

const files = createFileTools({ cwd: process.cwd(), writable: false });
const tools = new Registry(files).bind(['glob', 'grep', 'read_file']);
const step = batch(tools, [
  { id: 'find', name: 'glob', arguments: { pattern: 'src/**/*.ts' } },
  { id: 'title', name: 'grep', arguments: { pattern: 'title', include: '*.ts', mode: 'files' } },
]);
await dispatch(step, tools);
for (const entry of step.entries) console.log(entry.call.id, entry.modelContent);
```

| 工具 | 必需参数 | 适用场景 |
| --- | --- | --- |
| `glob` | `pattern` | 找到候选文件路径 |
| `grep` | `pattern` | 定位文本、列出命中文件或统计匹配次数 |
| `read_file` | `path` | 按行查看目标函数和周围上下文 |
| `write_file` | `path`、`content` | 新建或完整覆盖文本 |
| `apply_patch` | `patch` | 按上下文更新、添加、删除或移动文件 |

前三项可并行，写入和补丁独占当前批次。若搜索片段已足以唯一定位修改位置，可以直接提交补丁。读取历史不授予写权限，也不保护全文覆盖免受并发编辑的影响。

## 目录授权

相对路径以 `access.cwd` 为基准。Agent 的 `read_file`、`glob` 和 `grep` 可以使用绝对路径、`../` 或显式指定的符号链接访问工作目录外宿主进程可读的文件。搜索默认从工作目录开始，递归时跳过符号链接。外部文件内容可能进入模型上下文。

独立工作流节点的读写和 Agent 的写入都限于 `access.cwd` 及其子目录。默认可写，设置 `writable: false` 可改为只读。路径权限、工具绑定和宿主审批分别生效。

[路径解析](src/paths.ts)对授权根和目标取真实路径。新文件沿父级查找最近存在的祖先，再拼回未创建的部分。失效链接返回 `BROKEN_LINK`，越界或向只读目录写入返回 `FORBIDDEN_PATH`。独立节点读取越界或文件缺失时，错误详情提供当前工作目录和纠正建议。实际路径包含 `.git` 或 `.weave` 目录段时拒绝写入并返回 `PROTECTED_PATH`。移动操作同时检查来源和目标。

## 搜索文件

`glob` 和 `grep` 通过 Node 文件系统与独立 Worker 搜索，不依赖系统 Shell、`rg` 或外部搜索程序。`glob` 对路径匹配，不读取候选文件正文。`grep` 分段解码 UTF-8，按行匹配，遇到含空字节的二进制数据时跳过。

### 查询范围与结果

- `path` 默认是工作目录，也可指定具体目录或文件。输出路径相对于 `cwd`，统一使用 `/` 分隔。
- `glob.pattern` 和 `grep.include` 使用路径模式。带斜杠的模式匹配相对于搜索根的路径，其余模式匹配文件名。例如 `{ "path": "src", "pattern": "title", "include": "*.ts" }` 用于搜索 TypeScript 源码。
- `grep.pattern` 默认按字面量查找，`regex: true` 启用正则，`context` 可指定匹配前后各 0 至 20 行。默认区分大小写，`ignoreCase: true` 同时作用于匹配和文件筛选。
- 遍历按名称稳定排序，默认应用遍历途中读取的 `.gitignore`，跳过隐藏项、`node_modules`、`dist`、`build` 与 `coverage`。`includeIgnored: true` 可包含普通忽略项。遍历子项时始终跳过符号链接、`.git` 和 `.weave`。显式传入的搜索起点先独立进行真实路径授权。

| `grep.mode` | 结果单位 | 示例 |
| --- | --- | --- |
| `files` | 每个命中文件一条路径 | `src/notes.ts` |
| `count` | 每个文件的匹配次数，同一行可计多次 | `src/notes.ts: 3` |
| `content`，默认 | 每处匹配一条，含路径、行号、行内起点和正文 | `src/notes.ts:101:12: return note.title.trim();` |

行号从 1 开始，行内起点使用 JavaScript 正则匹配的 UTF-16 索引，从 0 开始。含表情等字符时，该索引不能直接用作 `read_file.columnOffset`。

### 限额与续查

`limit` 默认 200，允许 1 至 1,000。搜索展示器按 30,000 个 Unicode 码点生成模型文本，包含续查提示。独立 Worker 默认时限 10,000 毫秒，可用工厂的 `access.timeout` 调整。超时返回 `SEARCH_TIMEOUT` 并终止 Worker，取消返回 `cancelled`，无效正则返回 `INVALID_PATTERN`。

原始结果包括 `rows`、`errors` 和可选的 `next`。无法读取部分目录或文件时保留错误提示。只有没有记录且没有警告时才显示“无匹配”。

续查保留查询条件，传回模型文本中的 `cursor`。游标包含实际搜索根及查询的摘要、相对路径、行号、匹配起点、记录内码点偏移和变化标记。不要把原始 `next` 对象直接当作字符串参数。每次续页都会重新核对授权。

例如 230 项命中且字符额度充足时，默认分 200 项和 30 项两页。若整次响应只允许展示 120 项，使用展示器给出的游标从第 121 项继续。超长首项可分片，连片段都无法展示时保留原位置。改变查询条件可能得到 `INVALID_CURSOR`，续查目标发生变化或无法重新定位时返回 `SOURCE_CHANGED`。目录遍历没有快照保证，一致性要求较高时需重新查询。

## 读取文件

`workflow` 模式的独立 `read_file` 仅接收 `path`，最多读取 4 MiB。成功时 `text` 包含完整 UTF-8 原文，包括 BOM、混合行尾和末尾换行。空文件返回空串。超限返回 `FILE_TOO_LARGE`，读取前后文件身份或修改信息变化时返回 `SOURCE_CHANGED`。下文的分页参数仅适用于 Agent。

`read_file` 接受 UTF-8 文本，识别 BOM。含空字节或以 PDF 文件头开头的数据返回 `BINARY_FILE`，UTF-8 解码失败返回 `UNSUPPORTED_ENCODING`。工具先读取并解码文件再生成节选，展示上限不能用来估算读取大文件所需的内存。

```json
{ "path": "src/notes.ts", "offset": 100, "limit": 2 }
```

`offset` 是从 1 开始的行号，`limit` 为正整数，默认且最多 2,000 行。单行每次取至多 2,000 个 Unicode 码点，单次模型文本上限为 50,000 个码点。任一限制都可能提前结束读取。

原始结果的 `lines` 只含文本片段，不含行号和行尾分隔符。`total` 是文件总行数，`start` 是起点，`next` 是可选的后续位置。若文件有 340 行且两行完整展示，模型会看到形如下面的内容。

```text
100 | const title = note.title;
101 | return title.trim();
续读 {"offset":102,"columnOffset":0,"mark":"文件变化标记"}
```

续读时保留 `path`，附上实际返回的 `offset`、`columnOffset` 和 `mark`。标记来自真实路径、文件标识及内容摘要。传入旧标记时检测到变化会得到 `SOURCE_CHANGED`，省略标记则读取当前内容。空文件返回“空文件”，行号超出非空文件末尾返回 `EOF`，行内偏移超出该行长度返回 `INVALID_COLUMN`。

### 超长行算例

第 100 行若有 5,100 个码点，三次读取的 `offset` 都是 100，`columnOffset` 分别为 0、2,000、4,000。三段正文长度依次为 2,000、2,000 和 1,100。拼接原始片段时不插入行号或额外换行。

整次响应的预算可能再次缩减展示范围。若原始结果读取了第 1 至 800 行，模型只看到前 300 行，应按模型提示从 301 行开始。额度不足以展示一行时返回原位置，不能误判为空文件。

## 写入与补丁

`write_file` 接收完整文本，目标存在时覆盖。需要保证目标不存在时用 `*** Add File:`。已有目标只允许按文本操作，工具会预读已有内容以检查编码和换行。它不会比较调用者上次读取时的版本。

```diff
*** Begin Patch
*** Update File: src/notes.ts
@@
 export function title(note: Note) {
-    return note.title;
+    return note.title.trim();
 }
*** Add File: tests/fixtures/title.txt
+Example
*** End Patch
```

| 指令 | 约束 |
| --- | --- |
| `*** Add File:` | 目标不存在。新增行使用 `+` 前缀 |
| `*** Update File:` | 目标存在。用 `@@` 分隔修改块，空格开头为上下文，`-` 删除，`+` 新增 |
| `*** Move to:` | 紧随 Update 指令。目标不能存在，可同时修改正文或仅移动 |
| `*** Delete File:` | 目标存在，删除整个文件 |

[补丁匹配器](src/patch.ts)去掉 LF 或 CRLF 行尾后逐行比较。先精确匹配，没有命中时才忽略行尾空白，保留行首缩进。每块须包含原文上下文或删除行。多处匹配返回 `AMBIGUOUS_PATCH`，缺少原文返回 `MISSING_CONTEXT`，无匹配或修改块逆序重叠返回 `UNMATCHED_PATCH`。遇到重复函数时增加相邻上下文，工具不会自行猜测或改为全文覆盖。

独立 `write_file` 按 `content` 完整编码为 UTF-8，覆盖时也不沿用目标的 BOM 和行尾。Agent 写入新文件用 UTF-8、无 BOM、LF。已有文件保留 BOM。全文覆盖时原文件过半行以 CRLF 结束才采用 CRLF，否则使用 LF。局部补丁保留未修改行的换行特征，插入行优先沿用附近行的换行形式。

## 并发写入与恢复

```mermaid
flowchart TD
    A[解析全部操作并预检] --> B{目标和上下文有效}
    B -->|否| X[返回错误，不落盘]
    B -->|是| C[按策略授权，等待期间不持锁]
    C --> D[获取全部路径锁，重新预检]
    D --> E[登记写入意图]
    E --> F[按顺序执行，保存逐项结果]
    F --> G[释放锁或保留待核对占用]
```

`WriteCoordinator` 按实际路径去重排序后统一获取锁。移动同时占用来源和目标。用 `createFileTools(access, locks)` 可让多个注册表和业务导出共享协调器。同一补丁重复使用规范化后的路径返回 `DUPLICATE_PATH`，同文件多处修改应放入一个 Update 指令。

审批后、持锁后都会重新预检。目标签名变化返回 `TARGET_CHANGED`，只读根或补丁不再匹配时按实际错误停止。两个补丁若竞争同一段旧内容，后取得锁的调用必须按现有文件重新匹配。锁只协调使用同一协调器的写入，无法约束外部编辑器或 Shell。

### 多文件失败边界

预检阶段发现第三个文件上下文不匹配，前两个也不会写入。落盘阶段分别创建临时文件后更名，移动先写目标再移除来源。多个文件没有共同的回滚事务。若 A 已写入，B 遇到磁盘错误，C 尚未执行，`WRITE_FAILED` 的 `details` 会逐项说明。

| 状态 | 含义 |
| --- | --- |
| `changed` | 本项操作完成 |
| `failed` | 本项失败，检查 `error` |
| `copied` | 移动目标已写入，删除来源失败。进入核对等待，保留两端路径锁，核对过程不删除或覆盖文件 |
| `pending` | 因前项失败尚未执行 |

结果还包括操作类型、路径、目标和可用的前后摘要。若效果未知或结果未保存，协调器保留占用，后续写入得到 `PENDING_RECONCILIATION`。宿主重启时用 `hold(paths)` 恢复未核对占用，取得证据后用 `clear(paths)` 释放，不自动重放整份补丁。

## 开发与验证

[入口](src/index.ts)组装五种工具。[读取](src/read.ts)、[搜索遍历](src/search.ts)、[搜索展示与超时](src/find.ts)和[写入](src/write.ts)分别维护各自的输入与结果边界。

在仓库根目录执行 `node --import tsx --test packages/tool-file/tests/file.test.ts`。[临时目录测试](tests/file.test.ts)覆盖 UTF-8 长行、变化标记、混合换行、BOM、多路径竞争、审批后目标变更、同一行多个命中、长片段和 Worker 超时。
