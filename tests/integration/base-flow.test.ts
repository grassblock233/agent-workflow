import { emptyRepository } from '../fixtures/git';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Service } from '@weave/core';
import type { Graph } from '@weave/workflow';
import type { Resource, Snapshot, Workflow } from '@weave/core/public';

const root = mkdtempSync(join(tmpdir(), 'Weave 基础流程 '));
const proj = join(root, 'project');
mkdirSync(proj, { recursive: true });
const service = (name = 'db') =>
  new Service({
    templates: resolve('templates'),
    filename: join(root, name),
    stateDir: join(root, 'state'),
  });

function createWorkflow(s: Service, projectId: string, graph: Graph, name = '基础流程'): Resource<Workflow> {
  return s.projects.createWorkflow(projectId, { value: { name, graph } });
}
async function waitFor<T>(read: () => T | undefined, what: string, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    await new Promise((r) => setTimeout(r, 20));
    const value = read();
    if (value !== undefined) return value;
  }
  throw Error('等待超时：' + what);
}

test.after(() => rmSync(root, { recursive: true, force: true }));

test('保存的输入经文本模板进入结果展示，两次运行分别保留输入与输出', async () => {
  const s = service();
  try {
    const { id: projectId } = s.projects.create({ name: '基础流程工程', path: proj, templateId: 'blank' });
    emptyRepository(proj);
    const graph: Graph = {
      nodes: [
        { id: 'who', type: 'input', config: { value: '甲' } },
        { id: 'say', type: 'template', config: { template: '你好，{{称呼}}！' } },
        { id: 'show', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
      ],
      edges: [
        { id: 'e48', kind: 'data', from: ['who', 'value'], to: ['say', '称呼'] },
        { id: 'e49', kind: 'data', from: ['say', 'text'], to: ['show', 'text'] },
      ],
    };
    const workflow = createWorkflow(s, projectId, graph);
    const first = await s.startProject(projectId, { workflowId: workflow.id });
    await s.idle();
    graph.nodes[0].config.value = '乙';
    s.projects.updateWorkflow(projectId,workflow.id,{expectedVersion:workflow.version,value:{...workflow.value,graph}});
    const second = await s.startProject(projectId, { workflowId: workflow.id });
    await s.idle();
    const one = s.snapshot(first.runId),
      two = s.snapshot(second.runId);
    const text = (snap: Snapshot) => snap.graph.slots.find((slot) => slot.node === 'show')?.input?.text;
    assert.equal(one.status, 'completed');
    assert.equal(two.status, 'completed');
    assert.equal(text(one), '你好，甲！');
    assert.equal(text(two), '你好，乙！');
    const stored = JSON.parse(
      (await import('node:fs')).readFileSync(join(proj, '.weave', 'runs', first.runId + '.json'), 'utf8'),
    );
    assert.equal(stored.summary.status, 'completed');
    // 两次运行都包含各自的实际输入，新版本不会改变历史。
    const file = JSON.parse(
      (await import('node:fs')).readFileSync(
        join(proj, '.weave', 'workflows', workflow.id + '.json'),
        'utf8',
      ),
    );
    assert.equal(file.version, 2);
    assert.equal('versions' in file, false);
    assert.equal(file.value.graph.nodes[0].config.value, '乙');
  } finally {
    await s.close();
  }
});

test('保存草稿允许缺连线，启动运行前报出缺项；补全后可以运行', async () => {
  const s = service('db2');
  const dir = join(root, 'project2');
  mkdirSync(dir, { recursive: true });
  try {
    const { id: projectId } = s.projects.create({ name: '草稿工程', path: dir, templateId: 'blank' });
    emptyRepository(dir);
    const incomplete: Graph = {
      nodes: [
        { id: 'who', type: 'input', config: { value: '甲' } },
        { id: 'say', type: 'template', config: { template: '你好，{{称呼}}！' } },
        { id: 'show', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
      ],
      edges: [],
    };
    const draft = s.projects.createWorkflow(projectId, { value: { name: '草稿', graph: incomplete } });
    assert.equal(draft.version, 1);
    await assert.rejects(
      () => s.startProject(projectId, { workflowId: draft.id }),
      /MISSING_REQUIRED_INPUT/,
    );
    const complete: Graph = {
      nodes: [
        { id: 'who', type: 'input', config: { value: '甲' } },
        { id: 'say', type: 'template', config: { template: '你好，{{称呼}}！' } },
        { id: 'show', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
      ],
      edges: [
        { id: 'e113', kind: 'data', from: ['who', 'value'], to: ['say', '称呼'] },
        { id: 'e114', kind: 'data', from: ['say', 'text'], to: ['show', 'text'] },
      ],
    };
    const saved = s.projects.updateWorkflow(projectId, draft.id, {
      value: { name: '草稿', graph: complete },
      expectedVersion: draft.version,
    });
    assert.equal(saved.version, 2);
    const run = await s.startProject(projectId, { workflowId: saved.id });
    await s.idle();
    assert.equal(s.snapshot(run.runId).status, 'completed');
  } finally {
    await s.close();
  }
});

test('提问节点重启后等待仍在，回答一次只继续一次', async () => {
  let s = service('db3');
  const dir = join(root, 'project3');
  mkdirSync(dir, { recursive: true });
  try {
    const { id: projectId } = s.projects.create({ name: '提问工程', path: dir, templateId: 'blank' });
    emptyRepository(dir);
    const graph: Graph = {
      nodes: [
        {
          id: 'ask',
          type: 'question',
          config: { question: '要继续吗？', type: 'text', required: true, title: '请确认' },
        },
        { id: 'note', type:'note',config:{text:'操作提示'} },
        { id: 'show', type: 'end', config: { inputs:[{id:'text', label:'回答'}] } },
      ],
      edges: [{ id:'response', kind: 'data', from: ['ask', 'answer'], to: ['show', 'text'] }],
    };
    const workflow = createWorkflow(s, projectId, graph);
    const started = await s.startProject(projectId, { workflowId: workflow.id });
    await waitFor(
      () => s.snapshot(started.runId).interactions.find((item) => item.status === 'Pending'),
      '提问待办',
    );
    await s.close();
    s = service('db3');
    s.recover();
    const restored = s.snapshot(started.runId);
    assert.equal(restored.status, 'waiting');
    assert.equal(restored.interactions.filter((item) => item.status === 'Pending').length, 1);
    const item = restored.interactions.find((x) => x.status === 'Pending')!;
    assert.equal(item.kind, 'question');
    const q = item.questions[0];
    s.answer(item.id, item.revision, { [q.id]: { text: '继续' } });
    await s.idle();
    const done = s.snapshot(started.runId);
    assert.equal(done.status, 'completed');
    assert.equal(done.graph.slots.find((slot) => slot.node === 'show')?.input?.text, '继续');
    // 重复回答不会再次推进已完成的运行。
    assert.throws(() => s.answer(item.id, item.revision, { [q.id]: { text: '再来一次' } }));
    assert.equal(s.snapshot(started.runId).status, 'completed');
  } finally {
    await s.close();
  }
});

test('人工确认节点只接受一次选择并继续后续节点', async () => {
  const s = service('db4');
  const dir = join(root, 'project4');
  mkdirSync(dir, { recursive: true });
  try {
    const { id: projectId } = s.projects.create({ name: '确认工程', path: dir, templateId: 'blank' });
    emptyRepository(dir);
    const graph: Graph = {
      nodes: [
        {
          id: 'check',
          type: 'confirm',
          config: { question: '发布吗？', confirmLabel: '确认', cancelLabel: '取消', title: '发布确认' },
        },
        { id: 'note', type:'note',config:{text:'操作提示'} },
        { id: 'show', type: 'end', config: { inputs:[{id:'text', label:'回答'}] } },
      ],
      edges: [{ id:'response', kind: 'data', from: ['check', 'answer'], to: ['show', 'text'] }],
    };
    const workflow = createWorkflow(s, projectId, graph);
    const started = await s.startProject(projectId, { workflowId: workflow.id });
    const pending = await waitFor(
      () => s.snapshot(started.runId).interactions.find((item) => item.status === 'Pending'),
      '确认待办',
    );
    const q = pending.questions[0];
    const option = q.options.find((o) => o.label === '确认')!;
    s.answer(pending.id, pending.revision, { [q.id]: { selected: [option.id] } });
    await s.idle();
    const done = s.snapshot(started.runId);
    assert.equal(done.status, 'completed');
    assert.equal(done.graph.slots.find((slot) => slot.node === 'show')?.input?.text, '确认');
    assert.deepEqual(done.graph.slots.find((slot) => slot.node === 'check')?.output, {answer:'确认'});
  } finally {
    await s.close();
  }
});

test('C05 C07 独立工具按原文复制文件，非法编码与超限不触发写入', async () => {
  const s = service('exact');
  const dir = join(root, 'exact-files');
  mkdirSync(dir);
  try {
    const { id } = s.projects.create({ name: '文件复制', path: dir, templateId: 'blank' });
    emptyRepository(dir);
    const path = (value: string) => ({ source: 'literal', value });
    const graph: Graph = {
      nodes: [
        { id: 'read', type: 'tool', config: { name: 'read_file', params: { path: path('source') } } },
        {
          id: 'write',
          type: 'tool',
          config: { name: 'write_file', params: { path: path('dest'), content: { source: 'edge' } } },
        },
        { id: 'end', type: 'end', config: { inputs: [{id:'receipt',label:'回执'}] } },
      ],
      edges: [
        { id: 'e234', kind: 'data', from: ['read', 'text'], to: ['write', 'content'] },
        { id: 'e235', kind: 'data', from: ['write', 'text'], to: ['end', 'receipt'] },
      ],
    };
    const workflowId = createWorkflow(s, id, graph).id;
    const source = join(dir, 'source'),
      dest = join(dir, 'dest');
    async function run(bytes: Buffer) {
      writeFileSync(source, bytes);
      const { runId } = await s.startProject(id, { workflowId });
      await s.idle();
      return s.snapshot(runId);
    }
    const bom = String.fromCharCode(0xfeff),
      lf = String.fromCharCode(10),
      crlf = String.fromCharCode(13, 10);
    for (const text of [bom + ('中文' + crlf + 'a' + lf).repeat(2100) + '字'.repeat(6000), '正文' + lf, '']) {
      const bytes = Buffer.from(text);
      const snap = await run(bytes);
      assert.equal(snap.status, 'completed', JSON.stringify(snap.graph.slots.map((x) => x.reason)));
      assert.deepEqual(readFileSync(dest), bytes);
    }
    writeFileSync(dest, '原件');
    for (const bytes of [Buffer.from([0xff]), Buffer.alloc(4194305, 65)]) {
      const snap = await run(bytes);
      assert.notEqual(snap.status, 'completed');
      assert.equal(readFileSync(dest, 'utf8'), '原件');
    }
  } finally {
    await s.close();
  }
});

test('A02 A04 A06 工程保存文本图，兄弟调用区分默认值与空串', async () => {
  const s = service('text-project');
  const dir = join(root, 'text-project-files');
  mkdirSync(dir);
  try {
    const { id } = s.projects.create({ name: '文本', path: dir, templateId: 'blank' });
    emptyRepository(dir);
    const graph = JSON.parse(readFileSync('packages/workflow/tests/fixtures/text.json', 'utf8'));
    const workflowId = createWorkflow(s, id, graph).id;
    await assert.rejects(s.startProject(id, { workflowId, inputs: {} } as never), /INVALID_RUN_INPUTS/);
    const parent = {
      nodes: [
        { id: 'empty', type: 'input', config: { value: '' } },
        { id: 'left', type: 'call', config: { workflowId } },
        { id: 'right', type: 'call', config: { workflowId } },
        {
          id: 'out',
          type: 'end',
          config: {
            inputs: [
              { id: 'a', label: '甲' },
              { id: 'b', label: '乙' },
            ],
          },
        },
      ],
      edges: [
        { id: 's', kind: 'data', from: ['empty', 'value'], to: ['right', 'title'] },
        { id: 'a', kind: 'data', from: ['left', 'result'], to: ['out', 'a'] },
        { id: 'b', kind: 'data', from: ['right', 'result'], to: ['out', 'b'] },
      ],
    } as Graph;
    const main = createWorkflow(s, id, parent);
    const run = await s.startProject(id, { workflowId: main.id });
    await s.idle();
    const snap = s.snapshot(run.runId);
    assert.equal(snap.status, 'completed', snap.reason);
    assert.deepEqual(snap.graph.slots.find((slot) => slot.node === 'out')?.input, {
      a: '默认|正文',
      b: '|正文',
    });
  } finally {
    await s.close();
  }
});
