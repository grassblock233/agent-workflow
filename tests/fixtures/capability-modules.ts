import { commit, type Invocation } from '@weave/agent-node';
import type { Tool } from '@weave/tool';
import { implement } from '@weave/tool';
import type { Handler } from '@weave/workflow';
import type { ModuleRuntime } from '@weave/workflow-modules/shared';


const commitSlots: Record<string, string> = {
  submit_task_result: 'result',
  submit_review: 'review',
  report_blocker: 'blocker',
};

function reportCommitTools(invocation: Invocation): Tool[] {
  return Object.entries(commitSlots).map(([name,slot])=>implement({
    name,description:'验证提交后外部调用限制',parameters:{type:'object',additionalProperties:true}
  },(input,call)=>commit(invocation,slot,call.key,input)));
}

/**
 * 测试夹具模块：依次运行三个 Agent，分别通过 submit_task_result、submit_review 与
 * report_blocker 写入提交，再由脚本模型尝试调用 MCP 工具。
 */
export function commitBoundary(rt: ModuleRuntime): Handler {
  return {
    version: 1,
    title: '提交边界夹具',
    ports: () => ({ inputs: { task: 'String' }, outputs: { text: 'String' } }),
    async execute(ctx) {
      const definition = rt.role('mcp-committer');
      const agents = [];
      for (const slot of ['result', 'review', 'blocker'] as const) {
        const partner = await rt.agent(ctx, {
          key: 'commit-' + slot,
          task: '提交 ' + slot + ' 后继续调用外部工具',
          definition,
          extra: (_, invocation) => reportCommitTools(invocation),
        });
        if (partner.outcome.status !== 'completed') return partner.outcome;
        agents.push(partner.agent);
      }
      for (const agent of agents) await rt.releaseRole(agent.id, ctx.slot.id);
      return { status: 'completed', output: { text: '提交边界检查完成' } };
    },
  };
}

/**
 * 测试夹具模块：先创建实例 A 并结束调用，再创建同模板实例 B 加载技能，最后复用实例 A。
 * 用来验证实例复用不会继承其他实例的已加载集合。
 */
export function reuseInstances(rt: ModuleRuntime): Handler {
  return {
    version: 1,
    title: '实例复用夹具',
    ports: () => ({ inputs: { task: 'String' }, outputs: { text: 'String' } }),
    async execute(ctx) {
      const definition = rt.role('viewer');
      const first = await rt.agent(ctx, { key: 'first', task: '首次调用', definition });
      if (first.outcome.status !== 'completed') return first.outcome;
      const second = await rt.agent(ctx, { key: 'second', task: '加载技能', definition });
      if (second.outcome.status !== 'completed') return second.outcome;
      const reused = await rt.agent(ctx, {
        key: 'reused',
        task: '复用首个实例',
        definition,
        reuse: first.agent.id,
      });
      if (reused.outcome.status !== 'completed') return reused.outcome;
      await rt.releaseRole(first.agent.id, ctx.slot.id);
      await rt.releaseRole(second.agent.id, ctx.slot.id);
      return { status: 'completed', output: { text: '实例复用检查完成' } };
    },
  };
}
