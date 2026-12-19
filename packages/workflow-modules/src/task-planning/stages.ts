import type { Execution, Handler } from '@weave/workflow';
import {
  checkDesignLocal,
  missing,
  ref,
  stageIdentity,
  stageParent,
  stageSpec,
  type DesignSpec,
  type ModuleRuntime,
  type StageSpec,
} from '../shared';
import { planAuthorSpec, planPrepareSpec, planVerifySpec } from './graph';
import {
  checkPlan,
  planDraft,
  planningMaterial,
  renderPlan,
  taskValidator,
  type Planning,
  type PlanningMaterial,
  type TaskPlan,
} from './index';

function guard(ctx: Execution, spec: StageSpec) {
  const parent = stageParent(ctx, 'task-planning', 'planning');
  stageSpec(ctx.node.config, spec);
  const state = parent.slot.state.planning as Planning | undefined;
  if (!state?.id || !state.draft) throw Error('MISSING_PLANNING_STATE');
  stageIdentity(ctx.node.config, 'planId', state.id);
  stageIdentity(ctx.node.config, 'planVersion', state.version);
  return { parent, state };
}

export function planningStages(rt: ModuleRuntime): Record<string, Handler> {
  return {
    'plan-prepare': {
      version: 1,
      ports: (config) => stageSpec(config, planPrepareSpec),
      validate(config) {
        stageSpec(config, planPrepareSpec);
      },
      execute(ctx) {
        const { state } = guard(ctx, planPrepareSpec);
        const design = ctx.input.design as DesignSpec;
        if (!design || typeof design !== 'object' || design.kind !== 'design')
          throw Error('INVALID_DESIGN');
        // The design may reference a requirement whose body is not part of this module's input.
        checkDesignLocal(design);
        if (ctx.input.reason && state.reason === undefined)
          state.reason = ctx.input.reason;
        return {
          status: 'completed',
          output: { design, material: planningMaterial(rt, design, state) },
        };
      },
    },
    'plan-author': {
      version: 1,
      ports: (config) => stageSpec(config, planAuthorSpec),
      validate(config) {
        stageSpec(config, planAuthorSpec);
      },
      async execute(ctx) {
        const { parent, state } = guard(ctx, planAuthorSpec);
        const design = ctx.input.design as DesignSpec;
        const material = ctx.input.material as PlanningMaterial | undefined;
        if (!material || typeof material !== 'object' || !material.design)
          throw Error('MISSING_PLANNING_MATERIAL');
        return planDraft(rt, ctx, state, design, {
          material,
          planner: String(parent.node.config.planner ?? 'planner'),
        });
      },
    },
    'plan-verify': {
      version: 1,
      ports: (config) => stageSpec(config, planVerifySpec),
      validate(config) {
        stageSpec(config, planVerifySpec);
      },
      execute(ctx) {
        const { state } = guard(ctx, planVerifySpec);
        const design = ctx.input.design as DesignSpec;
        const plan = ctx.input.plan as TaskPlan;
        if (!plan || typeof plan !== 'object') return missing;
        // No model is called here: the formal plan was already committed by finalize_plan.
        if (state.questions?.some((question) => !question.decision))
          throw Error('UNRESOLVED_PLAN_QUESTION');
        for (const decision of state.decisions ?? [])
          if (!plan.decisions?.some((item) => item.answerRef === decision.answerRef))
            throw Error('MISSING_PLAN_DECISION ' + decision.answerRef);
        checkPlan(plan, design, taskValidator(rt));
        const delivered =
          state.delivered?.id === plan.id && state.delivered?.version === plan.version;
        if (!delivered) {
          // Registration is idempotent by the formal plan identity; the marker only avoids
          // emitting another publication checkpoint when the stage is replayed after a restart.
          rt.document(ctx, {
            source: ref(plan),
            group: design.requirementSpec?.id ?? design.id,
            title: design.title,
            kind: 'task',
            markdown: renderPlan(plan),
            value: plan,
          });
          state.delivered = { id: plan.id, version: plan.version };
          ctx.save('plan.delivered');
        }
        return { status: 'completed', output: { plan } };
      },
    },
  };
}
