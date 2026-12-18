---
description: "从受限目录发现技能、安全解析 YAML、生成确定性快照、监听变化并提供受管文件写入。"
kind: "package-reference"
---

# @weave/skill-filesystem

## 公开接口

`createFilesystemProvider({ roots, limits?, providerName?, watch?, readFile? })` 创建多来源提供方 `FilesystemSkillProvider`。`roots` 每项含 `source`、`path`，可选 `optional`、`order`、`writable`。提供方实现 `list()`、`resolve(candidate)`、`readResource(candidate, path)`，还会暴露 `refresh()`、`watch(listener)`、`snapshot()`、`dispose()`；首次 `list()` 会扫描，之后读取缓存快照，除非调用 `refresh()` 或触发监听。

`parseSkill(content, { source?, id?, path? })` 解析 UTF-8 Markdown 的 frontmatter 与正文，返回 `{ meta, body, diagnostics, valid, metadata }`。`snapshotBundle(target, { limits?, readFile? })` 接受目录或单个平铺 `.md` 文件，同样支持 `snapshotEntries(entries)`。`watchRoots(roots, { settleMs?, signal?, onChange, onDiagnostic })` 监听目录并在静默后合并事件。

`createManagedWriter({ roots, limits?, previewTtlMs?, now?, idGenerator?, onChange? })` 提供 `create`、`edit`、`previewImport`、`confirmImport` 和 `clearPreviews`。

## 行为与边界

每个根只扫描顶层的 `<name>/SKILL.md` 或 `<name>.md`，不把子目录 Markdown 当作新技能。根按 `source` 优先级和 `order` 扫描，真实路径相同的根只扫描高优先级项并报告 `SKILL_ROOT_DUPLICATE`；可选根缺失视为空，显式自定义根缺失或不可读会设置 `complete: false` 并返回诊断。同一根中平铺文件与目录同名会同时列出两个候选并报告 `SKILL_NAME_CONFLICT`。

解析拒绝重复键、自定义 YAML 标签、循环或超限别名；名称必须与目录名或平铺文件主名一致，否则返回诊断并跳过该条目。扫描不跟随符号链接，符号链接、特殊文件、超过 256 个文件、总计超过 8 MiB 或 `SKILL.md` 超过 256 KiB 都会产生诊断或 `SkillFsError`。二进制附件保留在清单中并标记 `binary: true`，`readResource` 只接受固定清单内的相对路径，返回 `{ binary: true, unsupported: true }` 而不返回内容。

监听约 250 毫秒合并事件；较旧的异步扫描按序号丢弃，内容相同的快照不推送、不增加 `revision`，监听失败产生 `SKILL_WATCH_FAILED` 并保留手动 `refresh()`。写入只允许 `project` 和 `local` 来源：新建与导入先写临时目录再原子发布，同名目录或平铺文件返回 `SKILL_CONFLICT`；编辑只替换 `SKILL.md`，校验 `expectedDigest` 是整个技能包的摘要，并保留未知元数据与附件；导入预览返回指纹、文件清单、字节数与被拒路径，确认时重新读取真实路径并复核指纹，变化返回 `SKILL_DIGEST_CHANGED`。删除、禁用和引用检查由上层负责。

## 示例

```ts
import { createFilesystemProvider, createManagedWriter } from '@weave/skill-filesystem';

const provider = createFilesystemProvider({
  roots: [
    { source: 'project', path: '/workspace/.weave/skills', optional: true },
    { source: 'project-agents', path: '/workspace/.agents/skills', optional: true },
    { source: 'custom:team', path: '/opt/team-skills' },
  ],
});
const listed = await provider.list();
const first = listed.candidates[0];
if (first) {
  const skill = await provider.resolve(first);
  const resource = await provider.readResource(first, 'references/severity.md');
}

const writer = createManagedWriter({
  roots: [{ source: 'project', path: '/workspace/.weave/skills' }],
  onChange: () => provider.refresh(),
});
const created = await writer.create({
  source: 'project',
  id: 'review',
  content: '---\nname: review\ndescription: 审查代码\n---\n\n先阅读测试。\n',
});
const edited = await writer.edit({
  source: 'project',
  id: 'review',
  content: '---\nname: review\ndescription: 审查代码\n---\n\n先阅读变更与测试。\n',
  expectedDigest: created.digest,
});
```

## 开发与验证

在仓库根目录执行 `node --import tsx --test packages/skill-filesystem/tests/*.test.ts`。测试使用临时目录覆盖解析、来源与根、平铺冲突、符号链接、快照限额、资源读取、监听合并、旧扫描丢弃、受管创建、编辑保留元数据和导入指纹复核。
