---
description: "按实例绑定的技能快照提供 skill 与 read_skill_resource 工具。"
kind: "package-reference"
---

# @weave/tool-skill

## 公开接口

`createSkillTools(scope)` 返回 `skill({ name })` 和 `read_skill_resource({ name, path })` 两个 `@weave/tool` 工具。`scope.skills` 提供实例已绑定的 `BoundSkill` 数组，每项包含 `source`、`id`、`skillKey`、解析后的 `meta`、整包 `digest`、固定正文 `content`、可选 `resources` 清单及 `enabled`。

`scope.readResource(skill, path, signal)` 是可注入的只读内容读取函数；`scope.budget({ tool, skill, requestedChars, path? })` 返回剩余字符数、布尔值或 `{ allowed?, maxChars?, reason? }`；`scope.isLoaded(skillKey)` 与 `scope.onLoaded(skill)` 用于读取调用方维护的已加载集合；`scope.allowModelInvocation(skill)` 可叠加模式限制。`skillToolDefinition()`、`readSkillResourceDefinition()` 与 `isSafeSkillResourcePath(path)` 单独导出。

## 行为与边界

工具只操作构造时捕获的绑定快照，不访问文件系统。`skill` 拒绝未绑定（`SKILL_NOT_BOUND`）、禁用（`SKILL_DISABLED`）、不允许模型调用（`SKILL_NOT_MODEL_INVOCABLE`）的技能。成功结果包含来源、摘要、正文和可读相对资源列表；首次成功加载会调用 `onLoaded` 一次，重复加载仍返回固定正文并标记 `alreadyLoaded`。完整渲染结果无法进入预算时返回 `SKILL_TOO_LARGE`，不返回截断正文，也不把技能标记为已加载。

`read_skill_resource` 要求技能已绑定的模型调用允许且处于已加载状态，只接受固定清单内的安全相对路径；绝对路径、父目录、反斜杠、空段或不在清单内的路径被拒绝（越界返回 `SKILL_RESOURCE_DENIED`，未列出返回 `SKILL_RESOURCE_NOT_FOUND`）。二进制资源返回 `SKILL_RESOURCE_UNSUPPORTED`，不进入读取回调。资源文本同样受预算约束，放不下时返回 `SKILL_TOO_LARGE`。同一作用域绑定重复或非法技能 id 会在创建工具时失败。

## 示例

```ts
import { Registry, batch, dispatch } from '@weave/tool';
import { skillKey, parseSkillMeta } from '@weave/skill';
import { createSkillTools, type SkillToolScope } from '@weave/tool-skill';

const meta = parseSkillMeta({ name: 'review', description: '审查代码变更' }).meta!;
const scope: SkillToolScope = {
  skills: [{
    source: 'project',
    id: 'review',
    skillKey: skillKey('project', 'review'),
    meta,
    digest: 'sha256:00',
    content: '先阅读变更与测试。',
    resources: [{ path: 'references/severity.md', bytes: 20 }],
  }],
  async readResource(_skill, path) {
    return path === 'references/severity.md' ? { text: '分级规则正文' } : undefined;
  },
  budget: request => request.tool === 'skill' ? 10_000 : 4_000,
};

const tools = new Registry(createSkillTools(scope));
const step = batch(tools, [
  { id: 'load', name: 'skill', arguments: { name: 'review' } },
  { id: 'resource', name: 'read_skill_resource', arguments: { name: 'review', path: 'references/severity.md' } },
]);
await dispatch(step, tools);
```

## 开发与验证

在仓库根目录执行 `node --import tsx --test packages/tool-skill/tests/tool-skill.test.ts`。测试覆盖绑定、标志、预算、加载去重、资源清单、越界与二进制资源。
