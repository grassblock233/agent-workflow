import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AgentDefinition,
  Edge,
  Graph,
  GraphEditRecord,
  Node,
  PublicFrame,
  PublicSlot,
  Resource,
} from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import { projects } from '../src/api/projects';
import {
  collectRunFrames,
  defaultModuleName,
  frameGraphCounts,
  framePolicySummary,
  graphEditLines,
  graphEdgeText,
  runFrameTitle,
} from '../src/run/frameLogic';

function node(
  id: string,
  type: Node['type'],
  extra: { label?: string; config?: Record<string, unknown> } = {},
): Node {
  return { id, type, config: extra.config ?? {}, ...(extra.label ? { label: extra.label } : {}) };
}

function frame(id: string, graph: Graph, slots: PublicSlot[] = []): PublicFrame {
  return { id, graph, status: 'running', slots, history: [] };
}

function slot(id: string, nodeId: string, child?: PublicFrame): PublicSlot {
  return {
    id,
    node: nodeId,
    status: child ? 'expanded' : 'pending',
    round: 1,
    ...(child ? { child } : {}),
  };
}

function catalog(agents: Resource<AgentDefinition>[] = []): NodeCatalog {
  return {
    nodes: [
      {
        type: 'agent',
        name: 'agent',
        title: 'Agent',
        version: 1,
        inputs: { task: 'String' },
        outputs: { text: 'String', data: 'JSON' },
      },
      {
        type: 'module',
        name: 'review',
        title: '审查模块',
        version: 1,
        inputs: {},
        outputs: {},
      },
    ],
    operators: [],
    tools: [],
    agents,
  };
}

test('递归收集根帧与带 child 的节点槽帧：标题、调用 ID 与路径', () => {
  const grandchild = frame('grandchild', {
    nodes: [node('g1', 'result', { label: '子成果' })],
    edges: [],
  });
  const child = frame(
    'child',
    {
      nodes: [node('c1', 'agent', { label: '子任务' }), node('c2', 'note')],
      edges: [{ kind: 'control', from: 'c1', to: 'c2' }],
    },
    [slot('slot-2', 'c1', grandchild)],
  );
  const root = frame(
    'root',
    {
      nodes: [
        node('n1', 'agent', { label: '编写' }),
        node('n2', 'module', { config: { name: 'review' } }),
        node('n3', 'result', { label: '汇总' }),
      ],
      edges: [{ kind: 'data', from: ['n1', 'text'], to: ['n3', 'text'] }],
    },
    [slot('slot-1', 'n1', child), slot('slot-2', 'n2'), slot('slot-0', 'n3')],
  );
  const entries = collectRunFrames(root, catalog(), '测试流程');
  assert.deepEqual(
    entries.map((entry) => ({
      key: entry.key,
      kind: entry.kind,
      title: entry.title,
      nodeInvocationId: entry.nodeInvocationId,
      parentNodeId: entry.parentNodeId,
      path: entry.path,
    })),
    [
      {
        key: 'root',
        kind: 'root',
        title: '测试流程',
        nodeInvocationId: undefined,
        parentNodeId: undefined,
        path: [],
      },
      {
        key: 'root/slot:slot-1',
        kind: 'child',
        title: '编写',
        nodeInvocationId: 'slot-1',
        parentNodeId: 'n1',
        path: ['n1'],
      },
      {
        key: 'root/slot:slot-1/slot:slot-2',
        kind: 'child',
        title: '子任务',
        nodeInvocationId: 'slot-2',
        parentNodeId: 'c1',
        path: ['n1', 'c1'],
      },
    ],
  );
  // Slots without a child frame are still listed in the root node list, not as frames.
  assert.equal(entries.length, 3);
  // Child frames keep their own graphs; the root count covers only the root graph.
  assert.deepEqual(frameGraphCounts(entries[0].frame), { nodes: 3, edges: 1 });
  assert.deepEqual(frameGraphCounts(entries[1].frame), { nodes: 2, edges: 1 });
  assert.equal(entries[1].slot?.id, 'slot-1');
});

test('根帧标题回退与节点槽标题解析：标签、角色名与目录标题', () => {
  const empty = frame('root', { nodes: [], edges: [] });
  assert.equal(collectRunFrames(empty)[0].title, '根图');
  assert.equal(collectRunFrames(empty, undefined, '  ')[0].title, '根图');

  const coder: AgentDefinition = { name: '编码者', systemPrompt: '写代码' };
  assert.equal(
    runFrameTitle(
      node('a', 'agent', { config: { template: 'coder' } }),
      'a',
      catalog([{ id: 'coder', version: 1, value: coder }]),
    ),
    '编码者',
  );
  assert.equal(
    runFrameTitle(node('a', 'agent', { config: { template: 'missing' } }), 'a', catalog()),
    'Agent',
  );
  assert.equal(
    runFrameTitle(node('m', 'module', { config: { name: 'review' } }), 'm', catalog()),
    '审查模块',
  );
  assert.equal(runFrameTitle(node('x', 'note', { label: '备注节点' }), 'x', catalog()), '备注节点');
  assert.equal(runFrameTitle(node('x', 'note'), 'x'), 'note');
  assert.equal(runFrameTitle(undefined, 'missing-node', catalog()), 'missing-node');
});

test('图变更摘要：新增、修改、删除节点与增删连线', () => {
  const edit: GraphEditRecord = {
    id: 'edit-1',
    at: '2026-12-17T10:00:00.000Z',
    by: '编排器',
    nodeInvocationId: 'slot-1',
    reason: '补充审查',
    before: { nodes: 2, edges: 1 },
    after: { nodes: 3, edges: 2 },
    changes: {
      addedNodes: [
        { id: 'n3', type: 'agent', label: '审查' },
        { id: 'n4', type: 'note' },
      ],
      updatedNodes: [
        {
          id: 'n1',
          before: { label: '编写', config: { model: 'a', temperature: 0.2 } },
          after: { label: '编码', config: { model: 'b', temperature: 0.2 } },
        },
        {
          id: 'n2',
          before: { config: { x: 1 } },
          after: { config: { x: 1 } },
        },
      ],
      removedNodes: [{ id: 'n0', type: 'note' }],
      addedEdges: [{ kind: 'data', from: ['n1', 'text'], to: ['n3', 'task'] }],
      removedEdges: [{ kind: 'control', from: 'n1', to: 'n2' }],
    },
  };
  assert.deepEqual(graphEditLines(edit), [
    '新增节点 审查（n3 · agent）',
    '新增节点 n4（note）',
    '修改节点 编码（n1）：名称 编写 → 编码；配置字段 model',
    '修改节点 n2',
    '删除节点 n0（note）',
    '新增连线 n1.text → n3.task',
    '删除连线 n1 → n2',
  ]);
  // A record with no node or edge changes still explains itself.
  assert.deepEqual(
    graphEditLines({
      ...edit,
      changes: {
        addedNodes: [],
        updatedNodes: [],
        removedNodes: [],
        addedEdges: [],
        removedEdges: [],
      },
    }),
    ['节点与连线没有变化'],
  );
});

test('连线摘要包含数据端口、条件分支与反馈映射', () => {
  assert.equal(graphEdgeText({ kind: 'data', from: ['a', 'out'], to: ['b', 'in'] }), 'a.out → b.in');
  assert.equal(
    graphEdgeText({
      kind: 'data',
      from: ['a', 'out'],
      to: ['b', 'in'],
      when: false,
      case: 'ok',
    }),
    'a.out → b.in（when=false，case=ok）',
  );
  const feedback: Edge = {
    kind: 'feedback',
    from: 'a',
    to: 'b',
    when: true,
    map: { value: 'result' },
    limit: 3,
  };
  assert.equal(graphEdgeText(feedback), 'a → b（when=true，映射 value，上限 3）');
  assert.equal(graphEdgeText({ kind: 'control', from: 'a', to: 'b', case: 'next' }), 'a → b（case=next）');
});

test('模块默认名与帧策略摘要', () => {
  assert.equal(defaultModuleName('编写'), '编写 模块');
  assert.equal(defaultModuleName('  编写  '), '编写 模块');
  assert.equal(defaultModuleName('编写模块'), '编写模块');
  assert.equal(defaultModuleName(''), '运行图 模块');
  assert.equal(framePolicySummary(undefined), '');
  assert.equal(framePolicySummary({}), '');
  assert.equal(
    framePolicySummary({ members: 4, depth: 1, templates: ['coder', 'reviewer'], models: ['m1'] }),
    '成员上限 4 · 嵌套深度 1 · 可用模板 coder、reviewer · 可用模型 m1',
  );
  assert.equal(
    framePolicySummary({ members: 0, depth: 0, templates: [], models: [] }),
    '成员上限 0 · 嵌套深度 0',
  );
});


test('项目 trace、终止运行与交互草稿/回答 API 使用约定路径与请求体', async () => {
  const storage = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
    key: () => null,
    length: 0,
  } as Storage;
  const originalStorage = (globalThis as { sessionStorage?: Storage }).sessionStorage;
  const originalFetch = globalThis.fetch;
  let calls: { url: string; init?: RequestInit }[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    if (url.endsWith('/session')) return { ok: true, status: 200, json: async () => ({ csrf: 'csrf' }) };
    return {
      ok: reply.status < 400,
      status: reply.status,
      json: async () => structuredClone(reply.body),
    };
  };
  (globalThis as { sessionStorage?: Storage }).sessionStorage = fakeStorage;
  globalThis.fetch = fakeFetch as typeof fetch;
  try {
    const last = () => calls.filter((call) => !call.url.endsWith('/session')).at(-1)!;
    const call = async (invoke: () => Promise<unknown>) => {
      calls = [];
      reply = { status: 200, body: {} };
      await invoke();
      return last();
    };

    reply = { status: 200, body: { entries: [], more: false, next: 0 } };
    let hit = await call(() =>
      projects.trace('p 1', 'r/2', {
        limit: 50,
        node: 'slot 1',
        invocation: 'inv-1',
        evidence: 'ev/1',
      }),
    );
    assert.equal(
      hit.url,
      '/api/v1/projects/p%201/runs/r%2F2/trace?limit=50&node=slot+1&invocation=inv-1&evidence=ev%2F1',
    );
    assert.equal(hit.init?.method, 'GET');
    assert.equal(hit.init?.body, undefined);

    hit = await call(() => projects.trace('p1', 'r1'));
    assert.equal(hit.url, '/api/v1/projects/p1/runs/r1/trace');
    assert.equal(hit.init?.method, 'GET');

    reply = { status: 200, body: { status: 'cancelling', version: 5 } };
    hit = await call(() => projects.cancelRun('r 1', 4));
    assert.equal(hit.url, '/api/v1/runs/r%201/cancel');
    assert.equal(hit.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(hit.init?.body)), { expectedVersion: 4 });

    reply = { status: 200, body: { id: 'i1', revision: 3 } };
    hit = await call(() =>
      projects.interactionDraft('i/1', { q1: { text: '草稿' } }, 2),
    );
    assert.equal(hit.url, '/api/v1/interactions/i%2F1/draft');
    assert.equal(hit.init?.method, 'PUT');
    assert.deepEqual(JSON.parse(String(hit.init?.body)), {
      answers: { q1: { text: '草稿' } },
      expectedVersion: 2,
    });

    reply = { status: 200, body: { id: 'i1', revision: 4, status: 'Answered' } };
    hit = await call(() =>
      projects.interactionAnswer('i1', { q1: { selected: ['o1'] } }, 3),
    );
    assert.equal(hit.url, '/api/v1/interactions/i1/answer');
    assert.equal(hit.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(hit.init?.body)), {
      answers: { q1: { selected: ['o1'] } },
      expectedVersion: 3,
    });

    // New runs start from the current definition: no version in the request body.
    reply = { status: 200, body: { id: 'r2', runId: 'r2', version: 1 } };
    hit = await call(() =>
      projects.startRun('p1', { workflowId: 'wf', inputs: { task: '检查' } }),
    );
    assert.equal(hit.url, '/api/v1/projects/p1/runs');
    assert.equal(hit.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(hit.init?.body)), {
      workflowId: 'wf',
      inputs: { task: '检查' },
    });

    // Library reads never request an old definition by number.
    reply = { status: 200, body: {} };
    hit = await call(() => projects.agent('p1', 'a 1'));
    assert.equal(hit.url, '/api/v1/projects/p1/agents/a%201');
    hit = await call(() => projects.module('p1', 'm 1'));
    assert.equal(hit.url, '/api/v1/projects/p1/modules/m%201');

    reply = { status: 409, body: { code: 'VERSION_CONFLICT', currentVersion: 4, message: '版本冲突' } };
    await assert.rejects(
      () => projects.cancelRun('r1', 3),
      (error: Error & { code?: string; currentVersion?: number }) =>
        error.code === 'VERSION_CONFLICT' && error.currentVersion === 4,
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalStorage === undefined) delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    else (globalThis as { sessionStorage?: Storage }).sessionStorage = originalStorage;
  }
});
