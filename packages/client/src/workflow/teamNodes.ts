import type { NodeType } from '@weave/contracts';
export const supervisorKind = 'superagent';
export const supervisorName = '编排并执行';

// Existing projects and snapshots keep their stored labels. Only replace the original default.
export function supervisorTitle(label?: string) {
  return !label?.trim() || label.trim() === '编排器' ? supervisorName : label;
}

export function paletteKind(node: NodeType) {
  return node.type === 'agent' && node.defaults?.mode === 'supervisor' ? supervisorKind : node.type;
}

const design = { id: 'design', label: '设计规格' };
export const teamNodes: NodeType[] = [
  {
    name: 'supervisor',
    title: supervisorName,
    defaults: {
      mode: 'supervisor',
      template: 'super-agent',
      inputs: [design, { id: 'feedback', label: '退回意见', required: false }],
      keepContext: true,
      confirm: true,
      members: 6,
      concurrency: 4,
    },
  },
  {
    name: 'review',
    title: '独立审查',
    defaults: {
      mode: 'normal',
      stage: 'review',
      template: 'reviewer',
      inputs: [design, { id: 'candidate', label: '候选说明' }],
    },
  },
].map((node) => ({
  ...node,
  type: 'agent',
  version: 1,
  inputs: Object.fromEntries(
    node.defaults.inputs.map((p) => [p.id, 'required' in p && !p.required ? 'String?' : 'String']),
  ),
  outputs: { text: 'String' },
}));
