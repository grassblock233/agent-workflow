import { randomUUID } from 'node:crypto';
import type { Execution, Graph, Handler, Values } from '@weave/workflow';
import {
  checkSpec,
  draft,
  jsonSafe,
  missing,
  readonlyRole,
  ref,
  renderSpec,
  specIndex,
  specReaderTools,
  specTools,
  stageIdentity,
  stageParent,
  stageSpec,
  type DesignSpec,
  type Draft,
  type ModuleRuntime,
  type RequirementSpec,
  type StageSpec,
} from '../shared';

/** Design identity, draft and delivery markers shared with the internal stage nodes. */
export type DesignState = {
  id: string;
  draft: Draft;
  /** Last formally committed design, kept so a resumed run can compare delivery identity. */
  committed?: DesignSpec;
  delivered?: { id: string; version: number };
};

const checkPorts: StageSpec = {
  name: 'design-check',
  inputs: { requirement: 'JSON' },
  outputs: { requirement: 'RequirementSpec', index: 'JSON' },
  fields: ['designId'],
};
const authorPorts: StageSpec = {
  name: 'design-author',
  inputs: { requirement: 'RequirementSpec', index: 'JSON' },
  outputs: { design: 'DesignSpec' },
  fields: ['designId'],
};
const commitPorts: StageSpec = {
  name: 'design-commit',
  inputs: { requirement: 'RequirementSpec', design: 'DesignSpec' },
  outputs: { design: 'DesignSpec' },
  fields: ['designId'],
};

function stageConfig(spec: StageSpec, designId: string): Values {
  return {
    name: spec.name,
    designId,
    inputs: structuredClone(spec.inputs),
    outputs: structuredClone(spec.outputs),
  };
}

/**
 * Fixed execution subgraph of `design-spec`: entry requirement → validate approved requirement →
 * design author → validate and deliver design → exit design.
 */
export function designGraph(designId: string): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { requirement: 'JSON' } } },
      {
        id: 'check',
        type: 'module',
        label: '校验获准需求',
        config: stageConfig(checkPorts, designId),
      },
      {
        id: 'author',
        type: 'module',
        label: '设计编写者',
        config: stageConfig(authorPorts, designId),
      },
      {
        id: 'commit',
        type: 'module',
        label: '校验并交付设计',
        config: stageConfig(commitPorts, designId),
      },
      { id: 'out', type: 'end', config: { inputs: { design: 'DesignSpec' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'requirement'], to: ['check', 'requirement'] },
      { kind: 'data', from: ['check', 'requirement'], to: ['author', 'requirement'] },
      { kind: 'data', from: ['check', 'index'], to: ['author', 'index'] },
      { kind: 'data', from: ['check', 'requirement'], to: ['commit', 'requirement'] },
      { kind: 'data', from: ['author', 'design'], to: ['commit', 'design'] },
      { kind: 'data', from: ['commit', 'design'], to: ['out', 'design'] },
    ],
  };
}

function stateOf(slot: { state: Values }): DesignState {
  const state = slot.state.design as DesignState | undefined;
  if (!state?.id || !state.draft) throw Error('MISSING_DESIGN_STATE');
  return state;
}

function guard(ctx: Execution, spec: StageSpec) {
  const parent = stageParent(ctx, 'design-spec', 'design');
  stageSpec(ctx.node.config, spec);
  const state = stateOf(parent.slot);
  stageIdentity(ctx.node.config, 'designId', state.id);
  return { parent, state };
}

export function design(rt?: ModuleRuntime): Handler {
  return {
    version: 1,
    title: '设计与验收条件',
    ports: () => ({ inputs: { requirement: 'RequirementSpec' }, outputs: { design: 'DesignSpec' } }),
    form: {
      author: { type: 'string', resource: 'agent-templates', title: '设计编写者', default: 'designer' },
    },
    validate(c) {
      rt?.role(String(c.author ?? 'designer'));
    },
    async execute(ctx) {
      if (ctx.signal.aborted) return { status: 'cancelled' };
      if (ctx.paused()) return { status: 'paused' };
      const req = ctx.input.requirement as RequirementSpec;
      const state = (ctx.slot.state.design ??= { draft: draft(), id: randomUUID() }) as DesignState;
      const child = ctx.slot.child;
      if (!child) {
        if (ctx.paused()) return { status: 'paused' };
        return {
          status: 'expand',
          graph: designGraph(state.id),
          input: { requirement: req },
          version: 1,
          limit: 1,
        };
      }
      if (child.status === 'cancelled') return { status: 'cancelled' };
      if (child.status === 'blocked') return { status: 'blocked', reason: child.reason ?? 'BLOCKED' };
      if (child.status !== 'completed') return { status: 'failed', reason: child.reason ?? 'CHILD_FAILED' };
      // Only the validated exit of the child frame may be published as the module output.
      const design = child.output?.design as DesignSpec | undefined;
      if (!design) return { status: 'failed', reason: 'MISSING_REQUIRED_OUTPUT' };
      checkSpec(design, req);
      return { status: 'completed', output: { design } };
    },
  };
}

export function designStages(rt: ModuleRuntime): Record<string, Handler> {
  return {
    'design-check': {
      version: 1,
      ports: (config) => stageSpec(config, checkPorts),
      validate(config) {
        stageSpec(config, checkPorts);
      },
      execute(ctx) {
        guard(ctx, checkPorts);
        const req = ctx.input.requirement as RequirementSpec;
        if (!req || typeof req !== 'object' || req.kind !== 'requirement')
          throw Error('INVALID_REQUIREMENT');
        checkSpec(req);
        return {
          status: 'completed',
          output: { requirement: req, index: jsonSafe(specIndex(req)) },
        };
      },
    },
    'design-author': {
      version: 1,
      ports: (config) => stageSpec(config, authorPorts),
      validate(config) {
        stageSpec(config, authorPorts);
      },
      async execute(ctx) {
        const { parent, state } = guard(ctx, authorPorts);
        const req = ctx.input.requirement as RequirementSpec;
        const index = ctx.input.index;
        const { agent, inv, outcome } = await rt.agent(ctx, {
          key: 'design',
          task: JSON.stringify({
            requirement: index ?? specIndex(req),
            decisions: req.decisions,
            goal: '为已获准需求编写设计规格与可观察验收条件',
          }),
          definition: readonlyRole(rt.role(String(parent.node.config.author ?? 'designer'))),
          extra: (_, i) => [
            ...specReaderTools({ requirement: req }),
            ...specTools(i, state.draft, { id: state.id, version: 1 }, [], req),
          ],
        });
        if (outcome.status !== 'completed') return outcome;
        await rt.releaseRole(agent.id, ctx.slot.id);
        // Chat text alone never counts: only a formally committed design may leave this stage.
        const design = inv.commits.design?.value as DesignSpec | undefined;
        if (!design) return missing;
        return { status: 'completed', output: { design } };
      },
    },
    'design-commit': {
      version: 1,
      ports: (config) => stageSpec(config, commitPorts),
      validate(config) {
        stageSpec(config, commitPorts);
      },
      execute(ctx) {
        const { state } = guard(ctx, commitPorts);
        const req = ctx.input.requirement as RequirementSpec;
        const design = ctx.input.design as DesignSpec;
        if (!design || typeof design !== 'object') return missing;
        checkSpec(design, req);
        state.committed = structuredClone(design);
        const delivered =
          state.delivered?.id === design.id && state.delivered?.version === design.version;
        if (!delivered) {
          // Registration is idempotent by the committed design identity; the marker only avoids
          // emitting another publication checkpoint when the stage is replayed after a restart.
          rt.document(ctx, {
            source: ref(design),
            group: req.id,
            title: design.title,
            kind: 'design',
            markdown: renderSpec(design),
            value: design,
          });
          state.delivered = { id: design.id, version: design.version };
          ctx.save('design.delivered');
        }
        return { status: 'completed', output: { design } };
      },
    },
  };
}
