import type { NodeType } from '@weave/contracts';
const design = { id: 'design', label: '设计规格' };
const review = { id: 'review', label: '审查意见' };
export const teamNodes: NodeType[] = [
  {
    name: 'supervisor',
    title: '编排器',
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
    name: 'integration',
    title: '代码汇总',
    defaults: {
      mode: 'normal',
      stage: 'integration',
      template: 'integrator',
      inputs: [{ id: 'results', label: '执行成果' }],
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
  { name: 'summary', title: '原编排器总结', defaults: { mode: 'summary', inputs: [review] } },
].map((node) => ({
  ...node,
  type: 'agent',
  version: 1,
  inputs: Object.fromEntries(
    node.defaults.inputs.map((p) => [p.id, 'required' in p && !p.required ? 'String?' : 'String']),
  ),
  outputs: { text: 'String' },
}));
