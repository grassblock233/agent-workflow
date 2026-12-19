import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { answer, call } from '../fixtures/model';
import { environment, taskData, reply } from '../fixtures/business';
import { order, toGraph, checkPlan, type TaskPlan } from '@weave/workflow-modules/task-planning';
import { importDesign } from '@weave/workflow-modules/shared';
import type { Service } from '@weave/core';
async function start(s: Service, workspaceId: string) {
  const workflowId = s.library.publish('workflows', {
    name: '独立编排',
    graph: {
      nodes: [
        { id: 'a', type: 'start', config: { outputs: { design: 'DesignSpec' } } },
        { id: 'b', type: 'module', config: { name: 'task-planning' } },
        { id: 'c', type: 'end', config: { inputs: { plan: 'TaskPlan' } } },
      ],
      edges: [
        { kind: 'data', from: ['a', 'design'], to: ['b', 'design'] },
        { kind: 'data', from: ['b', 'plan'], to: ['c', 'plan'] },
      ],
    },
  }).id;
  const design = s.documents.import(workspaceId, '标题', '去空格', ['拒绝空白']);
  return (await s.start({ workflowId, workspaceId, inputs: { design } })).id;
}
test('草稿循环可局部修复，发布后封闭，按稳定拓扑生成三步任务和依赖端口', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer(
      '',
      call('create_task', taskData('保存', ['T2']), 'c1'),
      call('create_task', taskData('测试', ['T1']), 'c2'),
      call('finalize_plan'),
    ),
    answer(
      '',
      call('update_task', { id: 'T1', dependencies: [] }),
      call('finalize_plan'),
      call('remove_task', { id: 'T1' }),
    ),
    answer('完成'),
  ]);
  const id = await start(s, workspaceId);
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'completed', view.reason);
  const plan = view.output!.plan as TaskPlan;
  const trace = JSON.stringify(s.trace(id));
  assert.match(trace, /CYCLE T1 T2/);
  assert.match(trace, /PLAN_SEALED/);
  assert.equal(plan.tasks.length, 2);
  const graph = toGraph(plan);
  assert.equal(graph.nodes.length, 8);
  assert.ok(
    graph.edges.some(
      (e) =>
        e.kind === 'data' && e.from[0] === 'collect-T1' && e.to[0] === 'prepare-T2' && e.to[1] === 'T1',
    ),
  );
  const md = readFileSync(view.artifacts[0].value.path as string, 'utf8');
  assert.match(md, /T2 测试/);
  // 编排模块展开真实子帧：准备材料、编排 Agent、核验正式计划各有实际输入输出。
  const parent = view.graph.slots.find((slot) => slot.node === 'b')!;
  assert.equal(parent.status, 'completed');
  assert.ok(parent.child);
  const child = parent.child!;
  assert.equal(child.status, 'completed');
  assert.deepEqual(
    child.graph.nodes.map((node) => node.id),
    ['in', 'prepare', 'author', 'verify', 'out'],
  );
  const labels = Object.fromEntries(child.graph.nodes.map((node) => [node.id, node.label]));
  assert.equal(labels.prepare, '准备编排材料');
  assert.equal(labels.author, '编排 Agent');
  assert.equal(labels.verify, '核验正式计划');
  const childSlots = new Map(child.slots.map((slot) => [slot.node, slot]));
  assert.equal(childSlots.get('prepare')?.status, 'completed');
  assert.equal((childSlots.get('prepare')!.input as any).design.id, plan.design.id);
  assert.equal((childSlots.get('prepare')!.output as any).material.design.id, plan.design.id);
  assert.ok((childSlots.get('prepare')!.output as any).material.templates.includes('executor'));
  assert.equal(childSlots.get('author')?.status, 'completed');
  assert.equal((childSlots.get('author')!.input as any).material.design.id, plan.design.id);
  assert.equal((childSlots.get('author')!.output as any).plan.id, plan.id);
  assert.equal(childSlots.get('verify')?.status, 'completed');
  assert.equal((childSlots.get('verify')!.input as any).plan.id, plan.id);
  assert.equal((childSlots.get('verify')!.output as any).plan.id, plan.id);
  const planState = (s.load(id).run.root.slots.b.state as any).planning;
  for (const node of child.graph.nodes.filter((node) => node.type === 'module')) {
    assert.equal(node.config.planId, planState.id);
    assert.equal(node.config.planVersion, 1);
  }
  // 准备与核验节点不调用模型：只有编排者一个实例，模型调用次数等于脚本回复数。
  const agents = Object.values(s.load(id).agents);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].definition.name, '任务编排器');
  assert.equal(agents[0].scope, childSlots.get('author')!.id);
  assert.equal(requests.length, 3);
  assert.throws(() => order([plan.tasks[1]]), /INVALID_DEPENDENCY/);
  const d = s.documents.design(workspaceId, plan.design);
  for (const t of plan.tasks) {
    t.acceptanceCriteria = [];
    t.verification = [];
  }
  assert.throws(() => checkPlan(plan, d, () => {}), /UNCOVERED_CRITERIA/);
  plan.deferred = [{ criterion: 'AC-1', owner: '审查人', reason: '集成后检查' }];
  checkPlan(plan, d, () => {});
  await s.close();
});
test('模型只声称完成不产生正式计划，授权之外的角色不能使用', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer(
      '',
      call('create_task', { ...taskData('保存'), agent: { type: 'template', templateId: 'no-agent' } }),
      call('finalize_plan'),
    ),
    answer('完成'),
  ]);
  const id = await start(s, workspaceId);
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'failed');
  assert.equal(view.reason, 'MISSING_REQUIRED_OUTPUT');
  assert.equal(view.artifacts.length, 0);
  assert.match(JSON.stringify(s.trace(id)), /INVALID_PLAN/);
  const parent = view.graph.slots.find((slot) => slot.node === 'b')!;
  assert.equal(parent.status, 'expanded');
  assert.ok(parent.child);
  assert.equal(parent.child!.status, 'failed');
  assert.equal(parent.child!.reason, 'MISSING_REQUIRED_OUTPUT');
  const childSlots = new Map(parent.child!.slots.map((slot) => [slot.node, slot]));
  assert.equal(childSlots.get('author')?.status, 'failed');
  assert.equal(childSlots.get('author')?.reason, 'MISSING_REQUIRED_OUTPUT');
  assert.equal(childSlots.get('verify')?.status, 'pending');
  await s.close();
});

test('编排器遇到业务决定先询问用户，回答前不能发布计划，重启后沿用回答', async (t) => {
  const { s, create, workspaceId, requests } = environment(t, [
    answer(
      '',
      call('create_task', taskData('保存'), 'make0'),
      call(
        'ask_plan_question',
        { problem: '验收条件冲突', impact: '无法确定保存结果', options: ['按原验收', '修改验收'] },
        'pq1',
      ),
    ),
    answer('', call('finalize_plan')),
    answer('完成'),
  ]);
  const id = await start(s, workspaceId);
  await s.idle();
  const waiting = s.snapshot(id);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.interactions.length, 1);
  const q = waiting.interactions[0];
  assert.equal(q.kind, 'plan_question');
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  reply(next, q, '按原验收', '按原验收继续');
  await next.idle();
  const done = next.snapshot(id);
  assert.equal(done.status, 'completed', done.reason);
  assert.equal(done.interactions.length, 1);
  assert.equal((done.output!.plan as TaskPlan).tasks.length, 1);
  const decisions = next.load(id).trace.filter((e) => e.type === 'plan.decision');
  assert.equal(decisions.length, 1);
  assert.equal((decisions[0].detail as any).answerRef, q.id);
  assert.equal((decisions[0].detail as any).version, 1);
  assert.match((decisions[0].detail as any).text, /按原验收/);
  // 等待归属于编排子帧的 Agent 节点；恢复后仍复用同一实例，只消费一次回答。
  const child = done.graph.slots.find((slot) => slot.node === 'b')!.child!;
  const author = child.slots.find((slot) => slot.node === 'author')!;
  assert.equal(author.status, 'completed');
  assert.equal(child.slots.find((slot) => slot.node === 'verify')?.status, 'completed');
  assert.equal(next.load(id).interactions[q.id].source, author.id);
  const agents = Object.values(next.load(id).agents);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].scope, author.id);
  assert.equal(requests.length, 3);
  assert.throws(() => reply(next, q, '修改验收'), /CONFLICT|ANSWERED|INVALID/);
});
test('存在未回答的计划问题时 finalize_plan 被拒绝', async () => {
  const { planningTools } = await import('@weave/workflow-modules/task-planning');
  const { importDesign } = await import('@weave/workflow-modules/shared');
  const design = importDesign('标题', '正文', ['条件']);
  const task = taskData('保存');
  const draft: any = { serial: 1, tasks: [task] };
  const inv = { status: 'running', commits: {}, requests: [] } as any;
  const state: any = {
    id: 'p',
    version: 1,
    draft,
    questions: [
      { id: 'p-v1-q1', version: 1, problem: '验收冲突', impact: '影响交付', options: ['修改验收'] },
    ],
  };
  const tools = planningTools(inv, draft, { id: 'p', version: 1 }, design, () => {}, state as any);
  const finalize = tools.find((tool) => tool.definition.name === 'finalize_plan')!;
  const result = await finalize.execute({}, {} as any);
  assert.equal(result.status, 'error');
  assert.equal((result as any).code, 'UNRESOLVED_PLAN_QUESTION');
});

test('计划的验证方式必须逐条覆盖任务的验收条件', () => {
  const design = importDesign('标题', '正文', ['条件一', '条件二']);
  const task = { ...taskData('实现', [], ['AC-1', 'AC-2']), id: 'T1' };
  const plan: any = {
    id: 'p',
    version: 1,
    design: { id: design.id, version: 1 },
    tasks: [task],
    deferred: [],
  };
  checkPlan(plan, design, () => {});
  assert.throws(
    () =>
      checkPlan(
        {
          ...plan,
          tasks: [
            {
              ...task,
              verification: [{ criterion: 'AC-1', method: '检查', kind: 'static' as const }],
            },
          ],
        },
        design,
        () => {},
      ),
    /MISSING_VERIFICATION/,
  );
  assert.throws(
    () =>
      checkPlan(
        {
          ...plan,
          tasks: [
            {
              ...task,
              verification: [
                { criterion: 'AC-1', method: '运行测试', kind: 'behavior' as const },
                { criterion: 'AC-2', method: '检查', kind: 'static' as const },
              ],
            },
          ],
        },
        design,
        () => {},
      ),
    /MISSING_VERIFICATION_COMMAND/,
  );
  assert.throws(
    () =>
      checkPlan(
        {
          ...plan,
          tasks: [
            {
              ...task,
              verification: [
                { criterion: 'AC-1', method: '检查', kind: 'static' as const },
                { criterion: 'AC-1', method: '再检查', kind: 'static' as const },
              ],
            },
          ],
        },
        design,
        () => {},
      ),
    /DUPLICATE_VERIFICATION/,
  );
  assert.throws(
    () =>
      checkPlan(
        {
          ...plan,
          tasks: [
            {
              ...task,
              verification: [
                { criterion: 'AC-1', method: '检查', kind: 'static' as const },
                { criterion: 'AC-2', method: '检查', kind: 'static' as const },
                { criterion: 'AC-9', method: '检查', kind: 'static' as const },
              ],
            },
          ],
        },
        design,
        () => {},
      ),
    /UNKNOWN_VERIFICATION_CRITERION/,
  );
});
