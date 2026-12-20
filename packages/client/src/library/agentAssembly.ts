import type { AgentDefinition } from '../api/library';
import { AGENT_TOOL_GROUPS, toolGroupState, toggleToolGroup, type AgentForm } from './agentLogic';
import type { IconName } from '../primitives/Icon';

export type Part = {
  id: string;
  category: '角色' | '推理' | '工具' | '扩展能力';
  label: string;
  summary: string;
  icon: IconName;
};

type Layout = NonNullable<AgentDefinition['layout']>;

export function placeParts(parts: Part[], saved: Layout = {}): Layout {
  const layout: Layout = {};
  for (const { id } of parts) {
    const point = saved[id];
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) layout[id] = point;
  }
  const occupied = Object.values(layout);
  parts.forEach(({ id }, index) => {
    if (layout[id]) return;
    const point = index === 0
      ? { x: 330, y: -14 }
      : index < 4
        ? { x: 0, y: (index - 2) * 150 }
        : { x: 660, y: (index - 4 - (parts.length - 5) / 2) * 132 };
    while (occupied.some(p => Math.abs(p.x - point.x) < 256 && Math.abs(p.y - point.y) < 132))
      point.y += 132;
    layout[id] = point;
    occupied.push(point);
  });
  return layout;
}

export function partsFor(form: AgentForm, base: AgentDefinition, model: string): Part[] {
  const parts: Part[] = [
    {
      id: 'role',
      category: '角色',
      label: 'Agent 角色',
      summary: form.name || '未命名',
      icon: 'person',
    },
    {
      id: 'prompt',
      category: '角色',
      label: '系统提示词',
      summary: form.systemPrompt.trim() || '待填写',
      icon: 'chat-square-text',
    },
    {
      id: 'model',
      category: '推理',
      label: '模型',
      summary: model,
      icon: 'cpu',
    },
    {
      id: 'steps',
      category: '推理',
      label: '最大步骤',
      summary: form.maxSteps ? form.maxSteps + ' 步' : '使用默认步数',
      icon: 'sliders',
    },
  ];
  for (const group of AGENT_TOOL_GROUPS) {
    if (toolGroupState(form.tools, group) !== 'none')
      parts.push({
        id: group.id,
        category: '工具',
        label: group.label,
        summary: group.tools.filter((t) => form.tools.includes(t)).join(' · '),
        icon: 'wrench',
      });
  }
  if (form.agentManage)
    parts.push({
      id: 'manage',
      category: '工具',
      label: 'Agent 管理',
      summary: '创建团队与分派任务',
      icon: 'people',
    });
  base.skills?.forEach((skill) =>
    parts.push({
      id: skillKey(skill),
      category: '扩展能力',
      label: skill.id,
      icon: 'stars',
      summary:
        '技能 · ' +
        { auto: '自动调用', always: '固定加载', manual: '手动选择' }[skill.mode] +
        (skill.required ? ' · 必需' : ''),
    }),
  );
  base.mcp?.forEach((binding) =>
    parts.push({
      id: 'mcp:' + binding.serverId,
      category: '扩展能力',
      label: binding.serverId,
      icon: 'boxes',
      summary: 'MCP · ' + binding.tools.length + ' 项工具' + (binding.required ? ' · 必需' : ''),
    }),
  );
  return parts;
}

export function skillKey(skill: { source: string; id: string }) {
  return 'skill:' + encodeURIComponent(JSON.stringify([skill.source, skill.id]));
}

// Keep detached parts editable in the draft. Preview and persistence share this projection.
export function connectedDraft(form: AgentForm, base: AgentDefinition, detached: Set<string>) {
  const active = { ...form };
  if (detached.has('prompt')) active.systemPrompt = '';
  if (detached.has('model')) active.model = '';
  if (detached.has('steps')) active.maxSteps = '';
  if (detached.has('manage')) active.agentManage = false;
  for (const group of AGENT_TOOL_GROUPS)
    if (detached.has(group.id)) active.tools = toggleToolGroup(active.tools, group, false);
  const definition = { ...base };
  if (base.skills) definition.skills = base.skills.filter((skill) => !detached.has(skillKey(skill)));
  if (base.mcp) definition.mcp = base.mcp.filter((binding) => !detached.has('mcp:' + binding.serverId));
  return { form: active, base: definition };
}

export type PartDraft = { key: string; form: AgentForm; base: AgentDefinition };

// 副本只保留自己的配置，接入时不能覆盖复制后编辑的其他节点。
export function copyPart(key: string, form: AgentForm, base: AgentDefinition): PartDraft {
  const others = partsFor(form, base, '').filter(p => p.id !== key);
  const draft = connectedDraft(form, base, new Set(others.map(p => p.id)));
  return { key, ...draft };
}

export function installPart(form: AgentForm, base: AgentDefinition, part: PartDraft) {
  const key = part.key;
  const next = { ...form };
  const definition = { ...base };
  if (key === 'prompt') next.systemPrompt = part.form.systemPrompt;
  else if (key === 'model') next.model = part.form.model;
  else if (key === 'steps') next.maxSteps = part.form.maxSteps;
  else if (key === 'manage') next.agentManage = true;
  else if (key.startsWith('skill:'))
    definition.skills = [...(base.skills ?? []).filter(s => skillKey(s) !== key), ...(part.base.skills ?? [])];
  else if (key.startsWith('mcp:'))
    definition.mcp = [...(base.mcp ?? []).filter(b => 'mcp:' + b.serverId !== key), ...(part.base.mcp ?? [])];
  else {
    const group = AGENT_TOOL_GROUPS.find(g => g.id === key)!;
    next.tools = [...toggleToolGroup(form.tools, group, false), ...group.tools.filter(t => part.form.tools.includes(t))];
  }
  return { form: next, base: definition };
}
