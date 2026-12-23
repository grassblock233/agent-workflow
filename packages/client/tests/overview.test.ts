import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prepareTextGraph } from '@weave/workflow/graph';
import { binaryNode, canvasEdge, from } from '../src/workflow/graph';
import type { Graph, Node, Snapshot, PublicFrame } from '@weave/contracts';
import { overview, arrange, flatten, portY, topology } from '../src/workflow/overview';

const nested = (id: string, graph: Graph): Node => ({
  type: 'module',
  id,
  label: '同名',
  config: { kind: 'composite', graph },
});
const call = (id: string, workflowId: string): Node => ({
  type: 'call',
  id,
  config: { workflowId },
});
test('运行中预览任务编排与执行时保留端口名、连线和退回上限', () => {
  const workflow = JSON.parse(readFileSync('templates/workflows/task-execution/text.json', 'utf8'));
  const { graph } = prepareTextGraph(workflow.graph);
  const labels = { lead: { inputs: { feedback: '审查意见' } } };
  const frame: PublicFrame = {
    id: 'root', graph, status: 'running', slots: [], history: [],
    portLabels: { execution: { child: labels } },
  };
  const run = { id: 'run', graph: frame, interactions: [] } as unknown as Snapshot;
  const root = overview({ id: 'main', workflow, run });
  const child = root.items.find(i => i.node.id === 'execution')!.child!;
  assert.deepEqual(child.portLabels, labels);
  const edges = (g: Graph) => g.edges.map(e => canvasEdge(e, binaryNode(g.nodes.find(n => n.id === from(e))!)));
  const draft = edges((workflow.graph as Graph).nodes.find(n => n.id === 'execution')!.config.graph as Graph);
  assert.ok(draft.some(e => e.sourceHandle === 'no' && e.targetHandle === 'feedback' && e.label === '否 · 退回 · 上限 3'));
  assert.deepEqual(edges(child.graph), draft);
});

test('H01 H06 三层同名实例独立展开，递归、断线与缺失只标注所在路径', () => {
  const leaf: Graph = {
    nodes: [call('again', 'main'), call('lost', 'other')],
    edges: [{ kind: 'control', from: 'lost', to: 'missing' }],
  };
  const inner: Graph = { nodes: [nested('deep', leaf)], edges: [] };
  const graph: Graph = {
    nodes: [nested('one', inner), nested('two', inner)],
    edges: [
      { kind: 'data', from: ['one', 'text'], to: ['two', 'in'] },
      {
        kind: 'feedback',
        from: 'two',
        to: 'one',
        when: false,
        map: { feedback: 'no' },
      },
    ],
  };
  const workflow = { name: '主图', graph };
  const before = structuredClone(workflow);
  const root = overview({
    id: 'main',
    workflow,
    resolve: (id) => (id === 'main' ? workflow : undefined),
  });
  const all = flatten(root);
  assert.equal(new Set(all.map((i) => i.key)).size, 8);
  assert.equal(all.filter((i) => i.issue?.startsWith('递归')).length, 2);
  assert.equal(all.filter((i) => i.issue?.startsWith('缺少')).length, 2);
  assert.match(root.items[1].child!.items[0].child!.issues[0], /main\/two\/deep/);
  const open = new Set(root.items.map((i) => i.key));
  assert.equal(flatten(root, open).length, 4);
  open.add(root.items[0].child!.items[0].key);
  assert.equal(flatten(root, open).length, 6);
  const { boxes } = arrange(root, open);
  assert.ok(boxes[1].x > boxes[0].x + boxes[0].width);
  assert.ok(boxes[0].height > boxes[1].height);
  assert.deepEqual(workflow, before);
});
test('H03 切换历史轮次时只用该槽的计划和执行帧', () => {
  const graph: Graph = {
    nodes: [
      { type: 'agent', id: 'lead', config: { mode: 'supervisor' } },
      nested('missing', { nodes: [], edges: [] }),
    ],
    edges: [],
  };
  const frame: PublicFrame = {
    id: 'f',
    status: 'completed',
    graph,
    slots: [{ id: 'b', node: 'lead', status: 'completed', round: 2 }],
    history: [{ id: 'a', node: 'lead', status: 'completed', round: 1 }],
  };
  const run = {
    id: 'r',
    graph: frame,
    interactions: [],
    boards: [
      {
        frame: 'f',
        owner: 'lead',
        teams: [{ version: 2 }, { version: 3 }],
        trees: [{ version: 2 }, { version: 3 }],
        plans: [
          { slot: 'a', version: 1 },
          { slot: 'a', version: 2 },
          { slot: 'b', version: 3 },
        ],
      },
    ],
  } as unknown as Snapshot;
  const source = { id: 'main', workflow: { name: '主图', graph }, run };
  const current = overview(source),
    previous = overview({ ...source, rounds: { f: 1 } });
  assert.deepEqual(
    current.items[0].board?.plans.map((p) => p.version),
    [3],
  );
  assert.deepEqual(
    previous.items[0].board?.plans.map((p) => p.version),
    [1, 2],
  );
  assert.deepEqual(
    previous.items[0].board?.teams.map((t) => t.version),
    [2],
  );
  assert.deepEqual(
    current.items[0].board?.trees.map((t) => t.version),
    [3],
  );
  assert.notEqual(previous.items[0].key, current.items[0].key);
  assert.equal(current.items[1].issue, '没有记录执行帧');
  assert.equal(current.items[1].child, undefined);
});

test('全览纵向分层，状态增量不改变几何，结构变化重算', () => {
  const child: Graph = {
    nodes: [
      {
        id: 'start',
        type: 'start',
        config: {
          outputs: [
            { id: 'a', label: '甲' },
            { id: 'b', label: '乙' },
          ],
        },
      },
      {
        id: 'end',
        type: 'end',
        config: {
          inputs: [
            { id: 'a', label: '甲' },
            { id: 'b', label: '乙' },
          ],
        },
      },
    ],
    edges: ['a', 'b'].map((id) => ({
      id,
      kind: 'data',
      from: ['start', id],
      to: ['end', id],
    })),
  };
  const graph: Graph = {
    nodes: [nested('mod', child)],
    edges: ['a', 'b'].map((id) => ({ kind: 'data', from: ['src', id], to: ['mod', id] })),
  };
  const layer = overview({ id: 'f', workflow: { name: '测试', graph } });
  const open = new Set([layer.items[0].key]);
  const layout = arrange(layer, open);
  const box = layout.boxes[0],
    inner = box.child!;
  assert.ok(inner.boxes[1].y >= inner.boxes[0].y + inner.boxes[0].height);
  assert.notEqual(portY(layout, box, 'to', 'a'), portY(layout, box, 'to', 'b'));
  const key = topology(layer, open);
  layer.items[0].active++;
  assert.equal(topology(layer, open), key);
  assert.notEqual(topology(layer, new Set()), key);
  child.edges.pop();
  assert.notEqual(topology(layer, open), key);
});

test('旧轮保留同槽重编排的额度，隐藏后续轮才放行的总结', () => {
  const graph: Graph = {
    nodes: ['lead', 'judge', 'finish'].map((id) => ({
      id,
      type: 'agent',
      config: {},
    })),
    edges: [
      { kind: 'data', from: ['lead', 'text'], to: ['judge', 'review'] },
      {
        kind: 'feedback',
        from: 'judge',
        to: 'lead',
        map: { feedback: 'no' },
        when: false,
      },
      { kind: 'data', from: ['judge', 'yes'], to: ['finish', 'result'] },
    ],
  };
  const frame: PublicFrame = {
    id: 'f',
    status: 'completed',
    graph,
    feedbackCounts: { judge: 2 },
    slots: graph.nodes.map(({ id }) => ({
      node: id,
      id,
      status: 'completed',
      round: id === 'finish' ? 1 : 2,
    })),
    history: [
      { node: 'lead', id: 'a', round: 1, status: 'completed', feedbackUsed: 1 },
      { node: 'judge', id: 'b', round: 1, status: 'completed' },
    ],
  };
  const source = {
    id: 'main',
    workflow: { name: '主图', graph },
    run: { id: 'r', graph: frame, interactions: [] } as unknown as Snapshot,
  };
  const previous = overview({ ...source, rounds: { f: 1 } });
  assert.equal(previous.items[1].used, 1);
  assert.equal(previous.items[2].slot, undefined);
  assert.equal(overview({ ...source, rounds: { f: 2 } }).items[1].used, 2);
  assert.equal(overview(source).items[2].slot?.id, 'finish');
});

test('H03 子帧回看旧轮时逐层隐藏发布结果，保留独立节点和原始快照', () => {
  const leaf: PublicFrame = {
    id: 'loop',
    status: 'completed',
    graph: { nodes: [{ type: 'agent', id: 'lead', config: {} }], edges: [] },
    slots: [{ id: 'second', node: 'lead', round: 2, status: 'completed' }],
    history: [{ id: 'first', node: 'lead', round: 1, status: 'completed' }],
  };
  function wrap(id: string, child: PublicFrame): PublicFrame {
    return {
      id,
      status: 'completed',
      history: [],
      graph: {
        nodes: [
          nested('module', child.graph),
          { type: 'agent', id: 'free', config: {} },
          { type: 'end', id: 'end', config: {} },
        ],
        edges: [{ kind: 'data', from: ['module', 'text'], to: ['end', 'result'] }],
      },
      slots: [
        {
          id: id + 'm',
          node: 'module',
          round: 1,
          status: 'completed',
          child,
          output: { text: '最终总结' },
        },
        { id: id + 'a', node: 'free', round: 1, status: 'completed' },
        {
          id: id + 'e',
          node: 'end',
          round: 1,
          status: 'completed',
          output: { result: '最终总结' },
        },
      ],
    };
  }
  const root = wrap('root', wrap('inner', leaf));
  const source = {
    id: 'main',
    workflow: { name: '测试', graph: root.graph },
    run: { id: 'r', graph: root, interactions: [] } as unknown as Snapshot,
  };
  const items = flatten(overview({ ...source, rounds: { loop: 1 } }));
  for (const i of items) {
    if (i.node.id === 'module' || i.node.id === 'end') {
      assert.equal(i.unpublished, true);
      assert.equal(i.slot?.output, undefined);
    }
    if (i.node.id === 'free') assert.equal(i.slot?.status, 'completed');
  }
  assert.equal(items.find((i) => i.node.id === 'lead')?.slot?.id, 'first');
  assert.equal(overview(source).items.find((i) => i.node.id === 'module')?.slot?.output?.text, '最终总结');
});

test('全览保持横向主链，分支并排，汇合后反馈不影响层级或草稿', () => {
  const child: Graph = {
    nodes: ['start', 'a', 'b', 'join', 'end'].map((id) => ({
      id,
      type: id === 'start' ? 'start' : id === 'end' ? 'end' : 'wait',
      config: {},
    })),
    edges: [
      ...['start:a', 'start:b', 'a:join', 'b:join', 'join:end'].map((pair) => {
        const [from, to] = pair.split(':');
        return { kind: 'control' as const, from, to };
      }),
      { kind: 'feedback', from: 'join', to: 'a', when: false, map: { value: 'value' }, limit: 3 },
    ],
  };
  const workflow = { name: 'main', graph: { nodes: [nested('a', child), nested('b', child)], edges: [] } };
  const before = structuredClone(workflow);
  const root = overview({ workflow, id: 'root' });
  const { boxes } = arrange(root, new Set(root.items.map((i) => i.key)), {
    a: { x: 0, y: 20 },
    b: { x: 300, y: 20 },
  });
  assert.equal(boxes[0].y, boxes[1].y);
  assert.ok(boxes[1].x > boxes[0].x + boxes[0].width);
  const [start, a, b, join, end] = boxes[0].child!.boxes;
  assert.equal(a.y, b.y);
  assert.ok(a.x + a.width < b.x && start.y < a.y && join.y > a.y && end.y > join.y);
  const feedback = boxes[0].child!.routes!.get(5)!;
  assert.ok(feedback.bends.some((point) => point.y < b.y && point.x > b.x + b.width));
  assert.deepEqual(workflow, before);
});

test('跨层依赖走左侧，回边和计数留在右侧，主线保持居中', () => {
  const graph: Graph = {
    nodes: ['entry', 'work', 'review', 'exit'].map((id) => ({ id, type: 'wait', config: {} })),
    edges: [
      { kind: 'control', from: 'entry', to: 'work' },
      { kind: 'control', from: 'work', to: 'review' },
      { kind: 'control', from: 'review', to: 'exit' },
      { kind: 'control', from: 'entry', to: 'review' },
      { kind: 'feedback', from: 'review', to: 'work', when: false, map: { value: 'value' }, limit: 12 },
    ],
  };
  const layer = overview({ id: 'root', workflow: { name: '测试', graph } });
  const { boxes, routes, width } = arrange(layer, new Set(), {}, {}, true);
  const work = boxes[1];
  for (const index of [0, 1, 2]) {
    const link = routes!.get(index)!;
    assert.equal(link.start.x, link.end.x);
    assert.equal(link.start.x, work.x + work.width / 2);
  }
  assert.ok(routes!.get(3)!.bends.every(({ x }) => x > 0 && x < work.x));
  const back = routes!.get(4)!;
  assert.ok(back.bends.every(({ x }) => x > work.x + work.width && x < width));
  assert.ok(back.label!.x + 36 <= width && back.label!.x - 36 >= work.x + work.width);
});
