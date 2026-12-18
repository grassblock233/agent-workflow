---
description: "定义技能来源、候选、元数据、诊断与注册表解析，供文件提供方和运行时复用。"
kind: "package-reference"
---

# @weave/skill

## 公开接口

`SkillRegistry` 合并多个 `SkillProvider` 的 `list()` 结果并提供 `resolve(ref)`。每个 `SkillProvider` 提供 `name`、`source`（多来源提供方另提供 `sources`）和 `order`，其 `list()` 返回 `{ candidates, complete, diagnostics }`，`resolve(candidate)` 返回包含正文的 `SkillDefinition`。候选携带解析后的 `SkillMeta`、整包 `digest`、文件清单 `files` 和可读资源清单 `resources`。

`parseSkillMeta(fields)` 解析 frontmatter 字段并返回 `{ meta, diagnostics, metadata }`。`parseSkillFlag(value)` 只接受布尔值、数字 `1`/`0` 以及不区分大小写的 `true/false`、`yes/no`、`on/off`、`1/0`。`skillKey(source, id)` 生成不透明的 URL 安全键，`decodeSkillKey` 还原来源与 id。`bundleDigest(entries)` 按 UTF-8 路径排序后，对每条 `path\0bytes\0digest\n` 做 SHA-256；`contentDigest` 返回 `sha256:<hex>`。

## 行为与边界

来源优先级固定为 `project`、`project-agents`、`custom:*`（按提供方或候选的 `priority` 顺序）、`local`、`user-agents`、`builtin`。跨来源同名时选择一个默认候选，其余来源保留在 `alternatives`。同一来源出现多个同名候选时全部报告为 `SKILL_DUPLICATE`，该来源不产生默认候选。显式指定 `source` 的解析不会回退到其他来源；来源缺失返回 `SKILL_SOURCE_MISSING`，条目缺失返回 `SKILL_NOT_FOUND`。

`disable-model-invocation` 默认 `false`，`user-invocable` 默认 `true`，`modelInvocable` 由前者取反。名称与描述必填；名称只接受 1 至 64 个小写字母、数字和单连字符。未知元数据原样保存在 `meta.metadata`，其中 `allowed-tools` 不参与授权。非法布尔值、缺失字段、非法名称都产生诊断且不返回可用元数据。提供方失败或不完整观察会把目录标记为 `complete: false`，但保留其他来源的可用条目。本包不访问 Node 文件系统，也不读取技能正文之外的内容。

## 示例

```ts
import { SkillRegistry, skillKey, type SkillProvider } from '@weave/skill';

const provider: SkillProvider = {
  name: 'memory',
  source: 'project',
  async list() {
    return {
      candidates: [{
        source: 'project',
        id: 'review',
        skillKey: skillKey('project', 'review'),
        provider: 'memory',
        meta: {
          name: 'review',
          description: '审查代码变更',
          disableModelInvocation: false,
          userInvocable: true,
          modelInvocable: true,
          metadata: {},
        },
        digest: 'sha256:00',
        files: [],
        resources: [],
      }],
      complete: true,
      diagnostics: [],
    };
  },
  async resolve(candidate) {
    return { ...candidate, content: '先阅读变更与测试。' };
  },
};

const registry = new SkillRegistry([provider]);
const catalog = await registry.list();
const result = await registry.resolve({ source: 'project', id: 'review' });
```

## 开发与验证

在仓库根目录执行 `node --import tsx --test packages/skill/tests/skill.test.ts`。测试覆盖元数据与标志解析、稳定键、来源优先级、跨来源候选、同来源冲突和提供方失败。
