import type { Graph, Values } from '@weave/workflow';
import type { StageSpec } from '../shared';

export const planPrepareSpec: StageSpec = {
  name: 'plan-prepare',
  inputs: { design: 'JSON', reason: 'JSON?' },
  outputs: { design: 'DesignSpec', material: 'JSON' },
  fields: ['planId', 'planVersion'],
};
export const planAuthorSpec: StageSpec = {
  name: 'plan-author',
  inputs: { design: 'DesignSpec', material: 'JSON' },
  outputs: { plan: 'TaskPlan' },
  fields: ['planId', 'planVersion'],
};
export const planVerifySpec: StageSpec = {
  name: 'plan-verify',
  inputs: { design: 'DesignSpec', plan: 'TaskPlan' },
  outputs: { plan: 'TaskPlan' },
  fields: ['planId', 'planVersion'],
};

function stageConfig(spec: StageSpec, planId: string, planVersion: number): Values {
  return {
    name: spec.name,
    planId,
    planVersion,
    inputs: structuredClone(spec.inputs),
    outputs: structuredClone(spec.outputs),
  };
}

/**
 * Fixed execution subgraph of `task-planning`: entry design/reason → prepare materials → planning
 * agent → verify committed plan → exit plan. The task execution graph still starts separately.
 */
export function planningGraph(planId: string, planVersion: number): Graph {
  return {
    nodes: [
      {
        id: 'in',
        type: 'start',
        config: { outputs: { design: 'JSON', reason: 'JSON?' } },
      },
      {
        id: 'prepare',
        type: 'module',
        label: '准备编排材料',
        config: stageConfig(planPrepareSpec, planId, planVersion),
      },
      {
        id: 'author',
        type: 'module',
        label: '编排 Agent',
        config: stageConfig(planAuthorSpec, planId, planVersion),
      },
      {
        id: 'verify',
        type: 'module',
        label: '核验正式计划',
        config: stageConfig(planVerifySpec, planId, planVersion),
      },
      { id: 'out', type: 'end', config: { inputs: { plan: 'TaskPlan' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'design'], to: ['prepare', 'design'] },
      { kind: 'data', from: ['in', 'reason'], to: ['prepare', 'reason'] },
      { kind: 'data', from: ['prepare', 'design'], to: ['author', 'design'] },
      { kind: 'data', from: ['prepare', 'material'], to: ['author', 'material'] },
      { kind: 'data', from: ['prepare', 'design'], to: ['verify', 'design'] },
      { kind: 'data', from: ['author', 'plan'], to: ['verify', 'plan'] },
      { kind: 'data', from: ['verify', 'plan'], to: ['out', 'plan'] },
    ],
  };
}
