import test from 'node:test';
import assert from 'node:assert/strict';
import { answer } from '../fixtures/model';
import { design, environment, planResponse } from '../fixtures/business';
import { material } from '../fixtures/execution';
import {
  checkSpec,
  importDesign,
  renderSpec,
  type DesignSpec,
  type RequirementSpec,
} from '@weave/workflow-modules/shared';
import type { TaskPlan } from '@weave/workflow-modules/task-planning';
import { modules, records, stages } from '@weave/workflow-modules';
import { types } from '@weave/core';
import type { Service } from '@weave/core';

const stageNames = [
  'design-check',
  'design-author',
  'design-commit',
  'plan-prepare',
  'plan-author',
  'plan-verify',
];

function requirement(s: Service, workspaceId: string) {
  const spec: RequirementSpec = {
    kind: 'requirement',
    id: 'req-1',
    version: 1,
    title: '笔记',
    sections: [{ id: 'S1', order: 1, title: '保存', markdown: '保存前去掉标题首尾空格。' }],
    requirements: [{ id: 'R-1', text: '去空格，拒绝全空白', sectionId: 'S1' }],
    decisions: [],
  };
  const ref = { id: spec.id, version: spec.version };
  s.documents.register({
    workspaceId,
    runId: 'fixture',
    workspace: s.library.current('workspaces', workspaceId).value,
    document: {
      source: ref,
      group: spec.id,
      title: spec.title,
      kind: 'requirement',
      markdown: renderSpec(spec),
      value: spec,
    },
  });
  return { ref, spec };
}

function designFlow(s: Service, spec: 'RequirementSpec' | 'JSON' = 'RequirementSpec') {
  return s.library.publish('workflows', {
    name: '独立设计',
    graph: {
      nodes: [
        { id: 'a', type: 'start', config: { outputs: { requirement: spec } } },
        { id: 'd', type: 'module', config: { name: 'design-spec', author: 'designer' } },
        { id: 'z', type: 'end', config: { inputs: { design: 'DesignSpec' } } },
      ],
      edges: [
        { kind: 'data', from: ['a', 'requirement'], to: ['d', 'requirement'] },
        { kind: 'data', from: ['d', 'design'], to: ['z', 'design'] },
      ],
    },
  }).id;
}

test('设计模块展开真实子帧，校验需求后编写并核验交付设计，只有编写者调用模型', async (t) => {
  const { s, workspaceId, requests } = environment(t, [...design()]);
  t.after(() => s.close());
  const { ref, spec } = requirement(s, workspaceId);
  const workflowId = designFlow(s);
  const id = (await s.start({ workspaceId, workflowId, inputs: { requirement: ref } })).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'completed', view.reason);
  const d = view.output!.design as DesignSpec;
  checkSpec(d, spec);
  const parent = view.graph.slots.find((slot) => slot.node === 'd')!;
  assert.equal(parent.status, 'completed');
  assert.ok(parent.child);
  const child = parent.child!;
  assert.equal(child.status, 'completed');
  assert.deepEqual(
    child.graph.nodes.map((node) => node.id),
    ['in', 'check', 'author', 'commit', 'out'],
  );
  const labels = Object.fromEntries(child.graph.nodes.map((node) => [node.id, node.label]));
  assert.equal(labels.check, '校验获准需求');
  assert.equal(labels.author, '设计编写者');
  assert.equal(labels.commit, '校验并交付设计');
  const checkNode = child.graph.nodes.find((node) => node.id === 'check')!;
  assert.deepEqual(checkNode.config.inputs, { requirement: 'JSON' });
  assert.deepEqual(checkNode.config.outputs, { requirement: 'RequirementSpec', index: 'JSON' });
  const state = (s.load(id).run.root.slots.d.state as any).design;
  assert.equal(checkNode.config.designId, state.id);
  assert.equal(state.id, d.id);
  for (const node of child.graph.nodes.filter((node) => node.type === 'module')) {
    assert.equal(node.config.designId, state.id);
    assert.ok(node.config.inputs && node.config.outputs);
  }
  const slots = new Map(child.slots.map((slot) => [slot.node, slot]));
  assert.equal(slots.get('in')?.status, 'completed');
  assert.equal((slots.get('in')!.output as any).requirement.id, ref.id);
  assert.equal(slots.get('check')?.status, 'completed');
  assert.equal((slots.get('check')!.input as any).requirement.id, ref.id);
  assert.equal((slots.get('check')!.output as any).requirement.id, ref.id);
  assert.equal((slots.get('check')!.output as any).index.sections[0].id, 'S1');
  assert.equal(slots.get('author')?.status, 'completed');
  assert.equal((slots.get('author')!.input as any).requirement.id, ref.id);
  assert.equal((slots.get('author')!.input as any).index.kind, 'requirement');
  assert.equal((slots.get('author')!.output as any).design.id, d.id);
  assert.equal(slots.get('commit')?.status, 'completed');
  assert.equal((slots.get('commit')!.input as any).design.id, d.id);
  assert.equal((slots.get('commit')!.output as any).design.id, d.id);
  assert.equal((slots.get('out')!.input as any).design.id, d.id);
  // 文档记录来自同一份正式设计，只登记一次。
  assert.equal(view.artifacts.length, 1);
  assert.equal(view.artifacts[0].value.kind, 'design');
  assert.deepEqual(view.artifacts[0].value.source, { id: d.id, version: 1 });
  assert.equal(view.artifacts[0].value.group, ref.id);
  assert.equal(s.specifications(workspaceId).length, 1);
  // prepare/commit 不调用模型：只有设计编写者一个实例，且只有两个模型请求。
  const agents = Object.values(s.load(id).agents);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].definition.name, '设计编写者');
  assert.equal(agents[0].scope, slots.get('author')!.id);
  assert.equal(agents[0].invocations.length, 1);
  assert.ok(agents[0].invocations[0].commits.design);
  assert.equal(requests.length, 2);
});

test('设计编写者未正式提交时子图失败，父槽保留失败路径且不发布输出', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('设计已经写好了，但只发送了聊天正文，没有调用 finalize_design_spec。'),
  ]);
  t.after(() => s.close());
  const { ref } = requirement(s, workspaceId);
  const workflowId = designFlow(s);
  const id = (await s.start({ workspaceId, workflowId, inputs: { requirement: ref } })).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'failed');
  assert.equal(view.reason, 'MISSING_REQUIRED_OUTPUT');
  assert.equal(view.output, undefined);
  const parent = view.graph.slots.find((slot) => slot.node === 'd')!;
  assert.equal(parent.status, 'expanded');
  assert.ok(parent.child);
  assert.equal(parent.child!.status, 'failed');
  assert.equal(parent.child!.reason, 'MISSING_REQUIRED_OUTPUT');
  const slots = new Map(parent.child!.slots.map((slot) => [slot.node, slot]));
  assert.equal(slots.get('check')?.status, 'completed');
  assert.equal(slots.get('author')?.status, 'failed');
  assert.equal(slots.get('author')?.reason, 'MISSING_REQUIRED_OUTPUT');
  assert.equal(slots.get('commit')?.status, 'pending');
  assert.equal(slots.get('out')?.status, 'pending');
  assert.equal(view.graph.slots.find((slot) => slot.node === 'z')?.status, 'pending');
  assert.equal(view.artifacts.length, 0);
  assert.equal(s.specifications(workspaceId).length, 0);
  const agents = Object.values(s.load(id).agents);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].invocations.some((inv) => inv.commits.design), false);
  assert.equal(requests.length, 1);
});

test('无效需求在进入编写者前被拒绝，校验节点报错且不调用模型', async (t) => {
  const { s, create, workspaceId, requests } = environment(t, []);
  let current = s;
  t.after(() => current.close());
  const bad = {
    kind: 'requirement',
    id: 'req-bad',
    version: 1,
    title: '坏需求',
    sections: [],
    requirements: [],
    decisions: [],
  };
  // 端口类型不允许把无效需求直接接入设计模块。
  const invalidFlow = designFlow(s, 'JSON');
  await assert.rejects(
    () => s.start({ workspaceId, workflowId: invalidFlow, inputs: { requirement: bad } }),
    /INVALID_PORT/,
  );
  // 即使旧检查点或绕过端口的输入把无效需求带进子帧，也在校验节点被拒绝。
  const { ref } = requirement(s, workspaceId);
  const workflowId = designFlow(s);
  let mutated = false,
    armed = false,
    cut = false;
  const original = s.db.save.bind(s.db);
  s.db.save = (w) => {
    if (w.type === 'node.expanded' && !mutated) {
      const child = (w.snapshot as any).run.root.slots.d.child;
      if (child) {
        mutated = true;
        armed = true;
        child.input.requirement = bad;
        return original(w);
      }
    }
    if (armed) {
      armed = false;
      cut = true;
      throw Error('SIMULATED_RESTART');
    }
    return original(w);
  };
  const id = (await s.start({ workspaceId, workflowId, inputs: { requirement: ref } })).id;
  await s.idle();
  assert.ok(mutated && cut);
  assert.equal(s.snapshot(id).status, 'running');
  await s.close();
  current = create();
  current.recover();
  await current.idle();
  const view = current.snapshot(id);
  assert.equal(view.status, 'failed');
  assert.equal(view.reason, 'INVALID_SECTIONS');
  const parent = view.graph.slots.find((slot) => slot.node === 'd')!;
  assert.ok(parent.child);
  const childSlots = new Map(parent.child!.slots.map((slot) => [slot.node, slot]));
  assert.equal(childSlots.get('in')?.status, 'completed');
  assert.equal(childSlots.get('check')?.status, 'failed');
  assert.equal(childSlots.get('check')?.reason, 'INVALID_SECTIONS');
  assert.equal(childSlots.get('author')?.status, 'pending');
  assert.equal(requests.length, 0);
  assert.equal(Object.keys(current.load(id).agents).length, 0);
  assert.equal(view.artifacts.length, 0);
});

test('设计交付后重启复用原设计身份，不重复登记文档也不再调用模型', async (t) => {
  const { s, create, workspaceId, requests } = environment(t, [...design()]);
  let current = s;
  t.after(() => current.close());
  const { ref } = requirement(s, workspaceId);
  const workflowId = designFlow(s);
  let armed = false,
    cut = false;
  const original = s.db.save.bind(s.db);
  s.db.save = (w) => {
    if (w.type === 'document.published' && !armed && !cut) {
      armed = true;
      return original(w);
    }
    if (armed) {
      armed = false;
      cut = true;
      throw Error('SIMULATED_RESTART');
    }
    return original(w);
  };
  const id = (await s.start({ workspaceId, workflowId, inputs: { requirement: ref } })).id;
  await s.idle();
  assert.ok(cut, '设计交付后、完成前模拟中断');
  const before = s.snapshot(id);
  assert.equal(before.status, 'running');
  const designId = (before.graph.slots
    .find((slot) => slot.node === 'd')!
    .child!.slots.find((slot) => slot.node === 'author')!.output as any).design.id as string;
  await s.close();
  current = create();
  current.recover();
  await current.idle();
  const done = current.snapshot(id);
  assert.equal(done.status, 'completed', done.reason);
  assert.equal((done.output!.design as DesignSpec).id, designId);
  assert.equal(done.artifacts.length, 1);
  assert.equal(
    current
      .artifacts()
      .filter(
        (item) =>
          (item.value as any).runId === id && (item.value as any).kind === 'design',
      ).length,
    1,
  );
  assert.equal(current.specifications(workspaceId).length, 1);
  const child = done.graph.slots.find((slot) => slot.node === 'd')!.child!;
  assert.equal(child.slots.find((slot) => slot.node === 'commit')?.status, 'completed');
  const state = (current.load(id).run.root.slots.d.state as any).design;
  assert.deepEqual(state.delivered, { id: designId, version: 1 });
  assert.equal(requests.length, 2, '恢复后只重放校验与交付节点，不另开编写实例');
});

test('同一设计模块被多次调用时各自拥有独立子帧与设计身份', async (t) => {
  const { s, workspaceId, requests } = environment(t, [...design(), ...design()], {
    nodes: 1,
  });
  t.after(() => s.close());
  const { ref } = requirement(s, workspaceId);
  const workflowId = s.library.publish('workflows', {
    name: '两次设计',
    graph: {
      nodes: [
        { id: 'a', type: 'start', config: { outputs: { requirement: 'RequirementSpec' } } },
        { id: 'd1', type: 'module', config: { name: 'design-spec', author: 'designer' } },
        { id: 'd2', type: 'module', config: { name: 'design-spec', author: 'designer' } },
        {
          id: 'z',
          type: 'end',
          config: { inputs: { first: 'DesignSpec', second: 'DesignSpec' } },
        },
      ],
      edges: [
        { kind: 'data', from: ['a', 'requirement'], to: ['d1', 'requirement'] },
        { kind: 'data', from: ['a', 'requirement'], to: ['d2', 'requirement'] },
        { kind: 'data', from: ['d1', 'design'], to: ['z', 'first'] },
        { kind: 'data', from: ['d2', 'design'], to: ['z', 'second'] },
      ],
    },
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { requirement: ref } })).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'completed', view.reason);
  const one = view.graph.slots.find((slot) => slot.node === 'd1')!;
  const two = view.graph.slots.find((slot) => slot.node === 'd2')!;
  assert.ok(one.child && two.child);
  assert.notEqual(one.child!.id, two.child!.id);
  assert.notEqual(
    one.child!.slots.find((slot) => slot.node === 'author')!.id,
    two.child!.slots.find((slot) => slot.node === 'author')!.id,
  );
  const state = s.load(id).run.root.slots;
  const firstId = (state.d1.state as any).design.id;
  const secondId = (state.d2.state as any).design.id;
  assert.notEqual(firstId, secondId);
  const first = view.output!.first as DesignSpec;
  const second = view.output!.second as DesignSpec;
  assert.equal(first.id, firstId);
  assert.equal(second.id, secondId);
  assert.equal(view.artifacts.length, 2);
  assert.equal(Object.values(s.load(id).agents).length, 2);
  assert.equal(requests.length, 4);
});

test('编排模块把 reason 放进准备材料与编排输入，并只发布核验通过的计划', async (t) => {
  const { s, workspaceId, requests } = environment(t, [...planResponse({
    title: '保存',
    description: '执行保存',
    deliverables: ['保存'],
    dependencies: [],
    agent: { type: 'template', templateId: 'executor' },
    acceptanceCriteria: ['AC-1'],
    verification: [{ criterion: 'AC-1', method: '核查文件内容', kind: 'static' }],
  })]);
  t.after(() => s.close());
  const designRef = s.documents.import(workspaceId, '标题', '去空格', ['拒绝空白']);
  const workflowId = s.library.publish('workflows', {
    name: '带原因编排',
    graph: {
      nodes: [
        {
          id: 'a',
          type: 'start',
          config: { outputs: { design: 'DesignSpec', reason: 'JSON' } },
        },
        { id: 'b', type: 'module', config: { name: 'task-planning', planner: 'planner' } },
        { id: 'z', type: 'end', config: { inputs: { plan: 'TaskPlan' } } },
      ],
      edges: [
        { kind: 'data', from: ['a', 'design'], to: ['b', 'design'] },
        { kind: 'data', from: ['a', 'reason'], to: ['b', 'reason'] },
        { kind: 'data', from: ['b', 'plan'], to: ['z', 'plan'] },
      ],
    },
  }).id;
  const reason = { trigger: '用户要求重新拆分', round: 2 };
  const id = (await s.start({ workspaceId, workflowId, inputs: { design: designRef, reason } })).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'completed', view.reason);
  const plan = view.output!.plan as TaskPlan;
  assert.equal(plan.tasks.length, 1);
  const child = view.graph.slots.find((slot) => slot.node === 'b')!.child!;
  const slots = new Map(child.slots.map((slot) => [slot.node, slot]));
  assert.deepEqual((slots.get('prepare')!.input as any).reason, reason);
  assert.deepEqual((slots.get('prepare')!.output as any).material.reason, reason);
  assert.deepEqual((slots.get('author')!.input as any).material.reason, reason);
  assert.deepEqual(material(requests[0]).reason, reason);
  assert.equal(slots.get('verify')?.status, 'completed');
  assert.equal(view.artifacts.length, 1);
  assert.equal(view.artifacts[0].value.kind, 'task');
  assert.equal(Object.values(s.load(id).agents).length, 1);
  assert.equal(requests.length, 2);
});

test('编排准备节点校验设计结构，无效设计不启动编排 Agent', async (t) => {
  const { s, workspaceId, requests } = environment(t, []);
  t.after(() => s.close());
  const bad: DesignSpec = { ...importDesign('坏设计', '设计正文', ['条件']), sections: [] };
  const designRef = { id: bad.id, version: bad.version };
  s.documents.register({
    workspaceId,
    runId: 'fixture',
    workspace: s.library.current('workspaces', workspaceId).value,
    document: {
      source: designRef,
      group: bad.id,
      title: bad.title,
      kind: 'design',
      markdown: renderSpec(bad),
      value: bad,
    },
  });
  const workflowId = s.library.publish('workflows', {
    name: '无效设计编排',
    graph: {
      nodes: [
        { id: 'a', type: 'start', config: { outputs: { design: 'DesignSpec' } } },
        { id: 'b', type: 'module', config: { name: 'task-planning' } },
        { id: 'z', type: 'end', config: { inputs: { plan: 'TaskPlan' } } },
      ],
      edges: [
        { kind: 'data', from: ['a', 'design'], to: ['b', 'design'] },
        { kind: 'data', from: ['b', 'plan'], to: ['z', 'plan'] },
      ],
    },
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { design: designRef } })).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'failed');
  assert.equal(view.reason, 'INVALID_SECTIONS');
  const parent = view.graph.slots.find((slot) => slot.node === 'b')!;
  assert.equal(parent.status, 'expanded');
  assert.ok(parent.child);
  const slots = new Map(parent.child!.slots.map((slot) => [slot.node, slot]));
  assert.equal(slots.get('in')?.status, 'completed');
  assert.equal(slots.get('prepare')?.status, 'failed');
  assert.equal(slots.get('prepare')?.reason, 'INVALID_SECTIONS');
  assert.equal(slots.get('author')?.status, 'pending');
  assert.equal(view.artifacts.length, 0);
  assert.equal(requests.length, 0);
  assert.equal(Object.keys(s.load(id).agents).length, 0);
});

test('内部阶段不在公共节点目录中，也不能作为用户节点导入或运行', async (t) => {
  const { s } = environment(t, []);
  t.after(() => s.close());
  const publicNodes = types({ modules, records, stages }).map((node) => node.name);
  for (const name of stageNames) assert.ok(!publicNodes.includes(name), name);
  for (const name of stageNames) {
    assert.throws(
      () =>
        s.validate({
          nodes: [
            { id: 'a', type: 'start', config: { outputs: {} } },
            { id: 'bad', type: 'module', config: { name } },
            { id: 'z', type: 'end', config: { inputs: {} } },
          ],
          edges: [],
        }),
      /INTERNAL_STAGE/,
      name,
    );
  }
  const flow = designFlow(s);
  const graph = s.library.current('workflows', flow).value.graph;
  graph.nodes.find((node) => node.id === 'd')!.config.name = 'design-author';
  assert.throws(() => s.validate(graph), /INTERNAL_STAGE/);
});
