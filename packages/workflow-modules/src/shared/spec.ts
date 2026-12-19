import { randomUUID } from 'node:crypto';
import { commit, type Invocation } from '@weave/agent-node';
import { implement, fail, ok, schema, type Tool } from '@weave/tool';
import type { Decision } from '../multi-agent-debate';
export type Ref = { id: string; version: number };
type Section = { id: string; order: number; title: string; markdown: string };
type Requirement = { id: string; text: string; sectionId: string };
type Criterion = { id: string; text: string; requirementIds: string[] };
type Base = Ref & { title: string; sections: Section[] };
export type RequirementSpec = Base & {
  kind: 'requirement';
  requirements: Requirement[];
  decisions: Decision[];
};
export type DesignSpec = Base & { kind: 'design'; requirementSpec?: Ref; acceptanceCriteria: Criterion[] };
export type Spec = RequirementSpec | DesignSpec;
export const ref = ({ id, version }: Ref): Ref => ({ id, version });
export const validRef = (v: any): v is Ref =>
  !!v &&
  typeof v.id === 'string' &&
  /^[a-z0-9-]+$/i.test(v.id) &&
  Number.isSafeInteger(v.version) &&
  v.version > 0;
const filled = (value: unknown) => typeof value === 'string' && !!value.trim();
const text = { type: 'string', pattern: '\\S' };
function validIds(rows: { id: string }[]) {
  return (
    Array.isArray(rows) &&
    rows.length &&
    rows.every((row) => filled(row?.id)) &&
    new Set(rows.map((row) => row.id)).size === rows.length
  );
}
export function checkSpec(s: Spec, req?: RequirementSpec) {
  if (
    !validRef(s) ||
    !filled(s.title) ||
    !validIds(s.sections) ||
    s.sections.some((x, i) => x.order !== i + 1 || !filled(x.title) || !filled(x.markdown))
  )
    throw Error('INVALID_SECTIONS');
  if (s.kind === 'requirement') {
    if (
      !validIds(s.requirements) ||
      s.requirements.some((r) => !filled(r.text) || !s.sections.some((x) => x.id === r.sectionId))
    )
      throw Error('INVALID_REQUIREMENT_REFERENCE');
    return;
  }
  if (s.kind !== 'design' || !validIds(s.acceptanceCriteria)) throw Error('MISSING_ACCEPTANCE_CRITERIA');
  if (
    req
      ? !s.requirementSpec ||
        req.id !== s.requirementSpec.id ||
        req.version !== s.requirementSpec.version
      : s.requirementSpec
  )
    throw Error('WRONG_REQUIREMENT_VERSION');
  const ids = new Set(req?.requirements.map((r) => r.id)),
    remaining = new Set(ids);
  for (const ac of s.acceptanceCriteria) {
    if (
      !filled(ac.text) ||
      !Array.isArray(ac.requirementIds) ||
      (req && !ac.requirementIds.length) ||
      new Set(ac.requirementIds).size !== ac.requirementIds.length
    )
      throw Error('INVALID_CRITERION');
    for (const id of ac.requirementIds) {
      if (!ids.has(id)) throw Error('UNKNOWN_REQUIREMENT ' + id);
      remaining.delete(id);
    }
  }
  if (remaining.size) throw Error('UNCOVERED_REQUIREMENTS ' + [...remaining].join(','));
}
/**
 * Validate the local structure of a DesignSpec when its referenced RequirementSpec body is not part
 * of the module input. Criterion requirement ids are still checked for shape, uniqueness and
 * non-emptiness when the design references a requirement, but their existence cannot be verified.
 */
export function checkDesignLocal(s: DesignSpec) {
  if (
    !validRef(s) ||
    !filled(s.title) ||
    !validIds(s.sections) ||
    s.sections.some((x, i) => x.order !== i + 1 || !filled(x.title) || !filled(x.markdown))
  )
    throw Error('INVALID_SECTIONS');
  if (s.kind !== 'design' || !validIds(s.acceptanceCriteria))
    throw Error('MISSING_ACCEPTANCE_CRITERIA');
  if (s.requirementSpec !== undefined && !validRef(s.requirementSpec))
    throw Error('INVALID_REQUIREMENT_REFERENCE');
  for (const ac of s.acceptanceCriteria) {
    if (
      !filled(ac.text) ||
      !Array.isArray(ac.requirementIds) ||
      new Set(ac.requirementIds).size !== ac.requirementIds.length ||
      ac.requirementIds.some((id) => !filled(id)) ||
      (s.requirementSpec && !ac.requirementIds.length) ||
      ac.requirementIds.some((id) => typeof id !== 'string')
    )
      throw Error('INVALID_CRITERION');
  }
}
export function importDesign(title: string, markdown: string, criteria: string[]): DesignSpec {
  if (!Array.isArray(criteria)) throw Error('MISSING_ACCEPTANCE_CRITERIA');
  const s: DesignSpec = {
    kind: 'design',
    id: randomUUID(),
    version: 1,
    title,
    sections: [{ id: 'S1', order: 1, title: '设计', markdown }],
    acceptanceCriteria: criteria.map((text, i) => ({
      id: 'AC-' + (i + 1),
      text,
      requirementIds: [],
    })),
  };
  checkSpec(s);
  return s;
}
export type Draft = {
  sections: Section[];
  requirements: Requirement[];
  criteria: Criterion[];
  serial: number;
  item: number;
};
export function draft(previous?: RequirementSpec): Draft {
  const sections = structuredClone(previous?.sections ?? []),
    requirements = structuredClone(previous?.requirements ?? []);
  return {
    sections,
    requirements,
    criteria: [],
    serial: Math.max(0, ...sections.map((s) => Number(s.id.slice(1)))),
    item: Math.max(0, ...requirements.map((r) => Number(r.id.slice(2)))),
  };
}
const order = { type: 'integer', minimum: 1 };
const submitSectionDefinition = {
  name: 'submit_section',
  description:
    '先用普通文本写一段完整的 Markdown，再在本条回复末尾调用本工具保存该段。没有前置正文会报错。一次只交一章。',
  parameters: schema({ title: text, order }, ['title']),
};

const updateSectionDefinition = {
  name: 'update_section',
  description: '按 ID 用同响应正文替换章节。只调整标题或顺序时设 moveOnly。',
  parameters: schema({ id: text, title: text, order, moveOnly: { type: 'boolean' } }, ['id']),
};

const removeSectionDefinition = {
  name: 'remove_section',
  description: '按 ID 删除草稿章节，发布前须修复失效的需求引用。',
  parameters: schema({ id: text }),
};

const listSectionsDefinition = {
  name: 'list_sections',
  description: '查看本稿章节、条目和引用对象。',
  parameters: schema({}),
};

const addAcceptanceCriterionDefinition = {
  name: 'add_acceptance_criterion',
  description: '登记可观察的验收条件和适用的需求 ID。传 id 可修订。',
  parameters: schema(
    {
      text,
      requirementIds: {
        type: 'array',
        items: text,
        minItems: 1,
        uniqueItems: true,
      },
      id: text,
    },
    ['text', 'requirementIds'],
  ),
};

const addRequirementDefinition = {
  name: 'add_requirement',
  description: '登记需求和章节 ID。传已存在的 id 修订需求。',
  parameters: schema({ text, sectionId: text, id: text }, ['text', 'sectionId']),
};

const removeRequirementDefinition = {
  name: 'remove_requirement',
  description: '删除已失效的需求。',
  parameters: schema({ id: text }),
};

function finalizeSpecDefinition(kind: 'design' | 'requirement') {
  return {
    name: 'finalize_' + kind + '_spec',
    description: '校验并发布本次正式版本，成功后自然结束调用。',
    parameters: schema({ title: text }),
  };
}

export const specGuidance = {
  id: 'specification',
  order: 420,
  render(available: ReadonlySet<string>) {
    return Object.entries({
      submit_section: '新增章节时先在本轮普通文本输出 Markdown 正文，再在同一回复调用章节提交工具。',
      update_section: '替换章节正文时在同一回复提供完整 Markdown 后调用更新工具。',
    })
      .filter(([name]) => available.has(name))
      .map(([, text]) => text)
      .join('');
  },
};

export const specDefinitions = [
  submitSectionDefinition,
  updateSectionDefinition,
  removeSectionDefinition,
  listSectionsDefinition,
  addAcceptanceCriterionDefinition,
  addRequirementDefinition,
  removeRequirementDefinition,
  finalizeSpecDefinition('design'),
  finalizeSpecDefinition('requirement'),
].map((definition) => ({ definition, guidance: specGuidance }));

export function specTools(
  inv: Invocation,
  d: Draft,
  v: Ref,
  decisions: Decision[],
  req?: RequirementSpec,
): Tool[] {
  const kind = req ? 'design' : 'requirement';
  const sections = d.sections;
  function reorder() {
    sections.forEach((s, i) => (s.order = i + 1));
  }
  function body() {
    const step = inv.requests.at(-1);
    if (
      step?.batch?.entries.filter(
        (e) =>
          ['submit_section', 'update_section'].includes(e.call.name) &&
          (e.call.arguments as any)?.moveOnly !== true,
      ).length !== 1
    )
      return fail('AMBIGUOUS_SECTION_BODY', '一条回复只能提交或改写一章，请逐章操作。');
    const md = step.reply?.text;
    return md?.trim()
      ? md
      : fail(
          'EMPTY_SECTION_BODY',
          '本次只收到了工具调用。下一条回复请先直接输出章节 Markdown 段落，紧接着在同一条回复末尾调用章节工具。工具调用之前必须已有普通文本，标题参数、推理和上一步的正文均不计入。请勿重复发送空调用。',
        );
  }
  const tools: Tool[] = [
    implement(
      submitSectionDefinition,
      ({ title, order = sections.length + 1 }) => {
        const markdown = body();
        if (typeof markdown !== 'string') return markdown;
        if (order > sections.length + 1) return fail('INVALID_ORDER');
        const id = 'S' + ++d.serial;
        sections.splice(order - 1, 0, { title, order, id, markdown });
        reorder();
        return ok({ id, order });
      },
      { guidance: specGuidance },
    ),
    implement(
      updateSectionDefinition,
      ({ id, title, order, moveOnly }) => {
        const idx = sections.findIndex((x) => x.id === id);
        if (idx < 0 || order > sections.length) return fail('INVALID_SECTION');
        const s = sections[idx],
          markdown = moveOnly ? s.markdown : body();
        if (typeof markdown !== 'string') return markdown;
        sections.splice(idx, 1);
        sections.splice((order ?? s.order) - 1, 0, {
          ...s,
          title: title ?? s.title,
          markdown,
        });
        reorder();
        return ok({ id });
      },
      { guidance: specGuidance },
    ),
    implement(removeSectionDefinition, ({ id }) => {
      const i = sections.findIndex((s) => s.id === id);
      if (i < 0) return fail('INVALID_SECTION');
      sections.splice(i, 1);
      reorder();
      return ok({ id });
    }),
    implement(listSectionsDefinition, () => ok({ draft: d, source: req?.requirements })),
    ...(req
      ? [
          implement<any>(addAcceptanceCriterionDefinition, ({ id, text, requirementIds }) => {
            if (!requirementIds.every((id: string) => req.requirements.some((r) => r.id === id)))
              return fail('UNKNOWN_REQUIREMENT');
            const prior = d.criteria.find((a) => a.id === id);
            if (id && !prior) return fail('INVALID_CRITERION');
            if (prior) Object.assign(prior, { text, requirementIds });
            else d.criteria.push({ id: 'AC-' + ++d.item, text, requirementIds });
            return ok(prior ?? d.criteria.at(-1));
          }),
        ]
      : [
          implement<any>(addRequirementDefinition, ({ id, text, sectionId }) => {
            if (!sections.some((s) => s.id === sectionId)) return fail('INVALID_SECTION');
            const prior = d.requirements.find((r) => r.id === id);
            if (id && !prior) return fail('UNKNOWN_REQUIREMENT');
            if (prior) Object.assign(prior, { text, sectionId });
            else d.requirements.push({ id: 'R-' + ++d.item, text, sectionId });
            return ok(prior ?? d.requirements.at(-1));
          }),
          implement<any>(removeRequirementDefinition, ({ id }) => {
            const i = d.requirements.findIndex((r) => r.id === id);
            if (i < 0) return fail('UNKNOWN_REQUIREMENT');
            d.requirements.splice(i, 1);
            return ok({ id });
          }),
        ]),
    implement(finalizeSpecDefinition(kind), ({ title }, call) => {
      if (!req && !inv.commits.discussion) return fail('DISCUSSION_REQUIRED');
      const s: Spec = req
        ? {
            ...v,
            title,
            sections,
            kind: 'design',
            acceptanceCriteria: d.criteria,
            requirementSpec: ref(req),
          }
        : {
            ...v,
            title,
            sections,
            kind: 'requirement',
            requirements: d.requirements,
            decisions,
          };
      try {
        checkSpec(s, req);
      } catch (e) {
        return fail((e as Error).message);
      }
      const saved = commit(inv, kind, call.key, s);
      return saved.status === 'success' ? ok(v) : saved;
    }),
  ];
  return tools.map((t) => ({
    ...t,
    execute: (args, c) => (inv.commits[kind] ? fail('ALREADY_COMMITTED') : t.execute(args, c)),
  }));
}
export function renderSpec(s: Spec) {
  const content = ['# ' + s.title, ...s.sections.map((x) => '## ' + x.title + '\n\n' + x.markdown)];
  if (s.kind === 'requirement') {
    content.push(
      '## 需求条目',
      ...s.requirements.map((r) => '- ' + r.id + ' (' + r.sectionId + ') ' + r.text),
    );
    if (s.decisions.length) content.push('## 用户决定', ...s.decisions.map((d) => '- ' + d.text));
  } else
    content.push(
      '## 验收条件',
      ...s.acceptanceCriteria.map(
        (a) =>
          '- ' +
          a.id +
          ' ' +
          a.text +
          (a.requirementIds.length ? ' (' + a.requirementIds.join(', ') + ')' : ''),
      ),
    );
  return content.join('\n\n') + '\n';
}

export function specIndex(s: Spec) {
  const base = {
    kind: s.kind,
    id: s.id,
    version: s.version,
    title: s.title,
    sections: s.sections.map((section) => ({
      id: section.id,
      title: section.title,
      length: section.markdown.length,
    })),
  };
  if (s.kind === 'requirement')
    return {
      ...base,
      requirements: s.requirements,
      decisions: s.decisions,
    };
  return {
    ...base,
    acceptanceCriteria: s.acceptanceCriteria,
    requirementSpec: s.requirementSpec,
  };
}
const readSpecDefinition = {
  name: 'read_spec',
  description:
    '按固定版本读取规格的完整索引、章节正文或条目详情。传 kind 与 section 读取章节正文，传 kind 与 item 读取需求条目或验收条件，只传 kind 返回完整索引。读取范围仅限本次固定的规格，不暴露其他实例的私有对话。',
  parameters: schema(
    {
      kind: { enum: ['requirement', 'design'] },
      section: text,
      item: text,
    },
    ['kind'],
  ),
};
const readSpecGuidance = {
  id: 'spec-reader',
  order: 430,
  render(available: ReadonlySet<string>) {
    return available.has('read_spec')
      ? '默认材料只含规格索引，需要正文或条目详情时调用 read_spec，按固定的 kind、section 或 item 读取。'
      : '';
  },
};
export function specReaderTools(specs: {
  requirement?: RequirementSpec;
  design?: DesignSpec;
}): Tool[] {
  return [
    implement(
      readSpecDefinition,
      ({ kind, section, item }: { kind: 'requirement' | 'design'; section?: string; item?: string }) => {
        if (kind === 'design') {
          const spec = specs.design;
          if (!spec) return fail('SPEC_UNAVAILABLE');
          if (section) {
            const found = spec.sections.find((entry) => entry.id === section || entry.title === section);
            if (!found)
              return fail(
                'UNKNOWN_SECTION',
                '可用章节：' + spec.sections.map((entry) => entry.id + ' ' + entry.title).join('、'),
              );
            return ok({ kind, id: spec.id, version: spec.version, section: found });
          }
          if (item) {
            const found = spec.acceptanceCriteria.find((entry) => entry.id === item);
            if (!found)
              return fail(
                'UNKNOWN_ITEM',
                '可用条目：' + spec.acceptanceCriteria.map((entry) => entry.id).join('、'),
              );
            return ok({ kind, id: spec.id, version: spec.version, item: found });
          }
          return ok(specIndex(spec));
        }
        const spec = specs.requirement;
        if (!spec) return fail('SPEC_UNAVAILABLE');
        if (section) {
          const found = spec.sections.find((entry) => entry.id === section || entry.title === section);
          if (!found)
            return fail(
              'UNKNOWN_SECTION',
              '可用章节：' + spec.sections.map((entry) => entry.id + ' ' + entry.title).join('、'),
            );
          return ok({ kind, id: spec.id, version: spec.version, section: found });
        }
        if (item) {
          const found = spec.requirements.find((entry) => entry.id === item);
          if (!found)
            return fail(
              'UNKNOWN_ITEM',
              '可用条目：' + spec.requirements.map((entry) => entry.id).join('、'),
            );
          return ok({ kind, id: spec.id, version: spec.version, item: found });
        }
        return ok(specIndex(spec));
      },
      { guidance: readSpecGuidance, concurrency: 'parallel' },
    ),
  ];
}
