import { repositoryFixture } from '../fixtures/git';
import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import type { AgentDefinition, Graph } from '@weave/core/public';
import { model, scripted, answer, call } from '../fixtures/model';

const root = mkdtempSync(join(tmpdir(), 'Weave Agent 浏览器 '));
mkdirSync(root, { recursive: true });
const projectDir = join(root, 'Agent 工程');
mkdirSync(projectDir);
repositoryFixture(projectDir);
let finishThinking!: () => void;
const thinking = new Promise<void>((resolve) => { finishThinking = resolve; });
const transport = scripted(
  async (request) => {
    const timer = setInterval(() => request.onEvent?.({ type: 'reasoning', text: '核对记忆权限\n' }), 150);
    try {
      await thinking;
    } finally {
      clearInterval(timer);
    }
    return answer('', { type: 'reasoning-summary', text: '本机专属摘要' }, call('memory_write', { pool: '共享 A', text: '验收记忆正文' }));
  },
  answer('写入完成'),
);
const service = new Service({
  templates: resolve('templates'),
  filename: join(root, 'state.db'),
  stateDir: join(root, 'local'),
  client: (m) => ({ ...transport.client, model: m }),
  defaults: {
    provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' },
    model: {
      name: 'fixture',
      providerId: 'default',
      id: 'fixture',
      window: model.window,
      maxOutput: model.maxOutput,
    },
  },
});
const project = service.projects.create({
  name: 'Agent 验收工程',
  path: projectDir,
  templateId: 'blank',
});
const app = createHttp(service);
app.use(express.static(resolve('dist')));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const p = await browser.newPage({
  locale: 'zh-CN',
  timezoneId: 'UTC',
  viewport: { width: 1440, height: 900 },
});
const errors: unknown[] = [];
p.on('pageerror', (error) => errors.push(error));

function readAgent(id: string): AgentDefinition {
  const file = JSON.parse(
    readFileSync(join(projectDir, '.weave', 'agents', id + '.json'), 'utf8'),
  ) as { format: string; version: number; value: AgentDefinition };
  assert.equal(file.format, 'weave.resource/3');
  assert.equal('versions' in file, false);
  return file.value;
}

try {
  await p.goto(url + '/#project/' + project.id + '/agents');
  await p.getByRole('heading', { name: 'Agent 节点库', exact: true }).waitFor();

  // 从内置只读模板复制到工程。
  const builtin = p
    .locator('.lib-agent-card')
    .filter({ hasText: '内置只读' })
    .filter({ hasText: '只读审查者' })
    .first();
  await builtin.getByRole('button', { name: /复制到工程/ }).click();
  const importDialog = p.getByRole('dialog', { name: '复制角色到工程', exact: true });
  await importDialog.waitFor();
  await importDialog.locator('#agent-import-id').fill('reviewer-a');
  await importDialog.locator('#agent-import-name').fill('只读审查者 A');
  await importDialog.getByRole('button', { name: /^复制到工程$/ }).click();
  await importDialog.waitFor({ state: 'detached' });
  const cardA = p.locator('.lib-agent-card').filter({ hasText: '只读审查者 A' });
  await cardA.waitFor();
  assert.equal(readAgent('reviewer-a').name, '只读审查者 A');

  // 用同一模板创建第二个角色，修改提示词并保存；第一个角色不变。
  await cardA.getByRole('button', { name: /^复制$/ }).click();
  const copyDialog = p.getByRole('region', { name: /复制 Agent/ });
  await copyDialog.waitFor();
  await copyDialog.locator('.studio-card-restore').waitFor();
  assert.equal(await copyDialog.locator('.react-flow__node.selected').count(), 0);
  const pane = copyDialog.locator('.react-flow__pane');
  const zoom = () => copyDialog.locator('.react-flow__viewport').evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a);
  const initialZoom = await zoom();
  await pane.dblclick({ position: { x: 12, y: 12 } });
  await p.waitForTimeout(350);
  assert.equal(await zoom(), initialZoom);
  await copyDialog.locator('.react-flow__node[data-id="role"]').click();
  await copyDialog.locator('#agent-editor-id').fill('reviewer-b');
  await copyDialog.locator('#agent-editor-name').fill('只读审查者 B');
  await copyDialog.locator('.react-flow__node[data-id="prompt"]').click();
  const prompt = copyDialog.locator('#agent-editor-prompt');
  const originalPrompt = readAgent('reviewer-a').systemPrompt;
  const variantPrompt = originalPrompt + '\n这是 B 角色的独立补充。';
  const toolbar = copyDialog.locator('.node-toolbar');
  await toolbar.getByText('复制').click();
  await prompt.fill(variantPrompt);
  await copyDialog.getByRole('button', { name: '重新接入' }).click();
  await copyDialog.locator('.react-flow__node[data-id^="copy:"]').click();
  assert.equal(await prompt.inputValue(), originalPrompt);
  await toolbar.getByText('删除').click();
  assert.equal(await copyDialog.locator('.react-flow__node[data-id^="copy:"]').count(), 0);
  await copyDialog.getByRole('tab', {name:'节点', exact: true}).click();
  const sidebar = p.locator('.studio-sidebar');
  const bounds = await sidebar.boundingBox();
  assert.ok(bounds && (await copyDialog.boundingBox())!.x >= bounds.x + bounds.width - 1);
  await copyDialog.getByRole('button', { name: '收起卡片' }).click();
  await copyDialog.getByRole('button', { name: '卡片', exact: true }).click();
  const search = copyDialog.getByRole('searchbox', { name: '搜索节点' });
  await search.fill('工具');
  assert.equal(await copyDialog.locator('.studio-node-group').count(), 1);
  await search.clear();
  await sidebar.getByText('能力库', { exact: true }).click();
  await copyDialog.waitFor({ state: 'hidden' });
  await sidebar.getByText('Agent 节点库', { exact: true }).click();
  await copyDialog.waitFor();
  await copyDialog.getByRole('button', { name: /工具 7/ }).click();
  assert.equal(await copyDialog.locator('.studio-node-item').filter({ hasText: '创建文件' }).count(), 0);
  await search.fill('创建文件');
  assert.equal(await copyDialog.locator('.studio-node-item').count(), 1);
  await copyDialog.locator('.studio-node-item').filter({hasText:'创建文件'}).click();
  await copyDialog.getByRole('button', {name:'断开连接'}).click();
  const source = copyDialog.locator('[data-id="create"] .react-flow__handle');
  const target = copyDialog.locator('[data-id="role"] [data-handleid="ability"]');
  await source.dragTo(target);
  const createEdge = copyDialog.locator('.react-flow__edge[data-id="link-create"]');
  const point = await createEdge.locator('.react-flow__edge-path').evaluate((path: SVGPathElement) => {
    const pos = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
    return { x: pos.x, y: pos.y };
  });
  await p.mouse.click(point.x, point.y);
  await copyDialog.locator('.edge-disconnect button').click();
  await createEdge.waitFor({ state: 'detached' });
  await copyDialog.getByRole('tab', {name:'预览',exact:true}).click();
  await copyDialog.getByText('完整提示词预览', { exact: true }).click();
  await copyDialog.getByRole('button', { name: '生成预览', exact: true }).click();
  await copyDialog.getByText('可见工具 read_file、glob、grep、finish_task', { exact: true }).waitFor();
  await copyDialog.locator('pre').filter({ hasText: '这是 B 角色的独立补充。' }).waitFor();

  await copyDialog.getByRole('button', { name: '保存副本', exact: true }).click();
  await copyDialog.waitFor({ state: 'detached' });
  const cardB = p.locator('.lib-agent-card').filter({ hasText: '只读审查者 B' });
  await cardB.waitFor();

  const a = readAgent('reviewer-a');
  const b = readAgent('reviewer-b');
  assert.equal(a.systemPrompt, originalPrompt);
  assert.equal(b.systemPrompt, variantPrompt);
  assert.deepEqual(b.tools, ['read_file', 'glob', 'grep']);
  assert.equal(b.outputs,undefined);
  assert.equal(b.inputs,undefined);

  // 重开工程后角色提示词和工具范围与保存前一致。
  await p.reload();
  await p.getByRole('heading', { name: 'Agent 节点库', exact: true }).waitFor();
  const reopened = p.locator('.lib-agent-card').filter({ hasText: '只读审查者 B' });
  await reopened.getByRole('button', { name: /^编辑$/ }).click();
  const editDialog = p.getByRole('region', { name: /编辑 Agent/ });
  await editDialog.waitFor();
  const role = editDialog.locator('.react-flow__node[data-id="role"]');
  const edge = editDialog.locator('[data-id="link-prompt"] .react-flow__edge-path');
  await edge.waitFor();

  const originalPath = await edge.elementHandle();
  const beforeDrag = await edge.getAttribute('d');
  const box = (await role.boundingBox())!;
  await p.mouse.move(box.x + 40, box.y + 40);
  await p.mouse.down();
  await p.mouse.move(box.x + 70, box.y + 95, { steps: 18 });
  await p.mouse.up();
  assert.notEqual(await edge.getAttribute('d'), beforeDrag);
  assert.ok(await originalPath!.evaluate(path => path.isConnected), '拖动期间连线不应卸载重建');
  const position = () => role.evaluate(node => node.style.transform);
  const dragged = await position();
  const view = () => editDialog.locator('.react-flow__viewport').evaluate(node => node.style.transform);
  await editDialog.getByRole('button', { name: '缩小', exact: true }).click();
  await p.waitForTimeout(350);
  const zoomed = await view();
  await editDialog.getByRole('button', { name: '保存', exact: true }).click();
  await editDialog.waitFor({ state: 'detached' });
  assert.notDeepEqual(readAgent('reviewer-b').layout?.role, b.layout?.role);
  assert.ok(!b.layout?.create);
  await p.reload();
  await reopened.getByRole('button', { name: /^编辑$/ }).click();
  await edge.waitFor();
  await editDialog.locator('.studio-card-restore').waitFor();
  assert.equal(await editDialog.locator('.react-flow__node.selected').count(), 0);
  assert.equal(await position(), dragged);
  assert.equal(await view(), zoomed);
  await editDialog.locator('.studio-card-restore').click();
  await editDialog.getByRole('searchbox', { name: '搜索节点' }).waitFor();
  await role.click();
  const label = editDialog.locator('label[for="agent-editor-name"]');
  const required = await label.getByText('必填', { exact: true }).boundingBox();
  const nameField = await editDialog.locator('#agent-editor-name').boundingBox();
  assert.ok(
    required && nameField && required.x < nameField.x + 90 && required.x > nameField.x + 25,
    JSON.stringify({ required, nameField }),
  );
  assert.equal(await editDialog.getByText('工程内 ID').count(), 0);
  await editDialog.locator('.react-flow__node[data-id="prompt"]').click();
  assert.equal(await editDialog.locator('#agent-editor-prompt').inputValue(), variantPrompt);
  assert.equal(await editDialog.locator('.react-flow__node header').filter({hasText:'读取文件'}).count(), 1);
  assert.equal(await editDialog.locator('.react-flow__node header').filter({hasText:'搜索文件'}).count(), 1);
  assert.equal(await editDialog.locator('.react-flow__node header').filter({hasText:'创建文件'}).count(), 0);
  assert.equal(await editDialog.locator('.react-flow__node header').filter({hasText:'修改文件'}).count(), 0);
  assert.equal(await editDialog.getByText(/命名输出|外部输入|图编辑/).count(),0);
  await editDialog.getByRole('button', { name: '取消', exact: true }).click();
  await editDialog.waitFor({ state: 'detached' });

  // 工作流中的 Agent 节点只公开最终回复正文。
  await p.goto(url + '/#project/' + project.id + '/workflow/main');
  await p.locator('.studio-shell').waitFor();
  await p.locator('.studio-tab').filter({ hasText: '主流程' }).waitFor();
  await p.locator('.studio-node-item').filter({ hasText: 'Agent' }).first().click();
  await p.locator('.react-flow__node').filter({ hasText: 'Agent' }).first().waitFor();
  const agentNode = p.locator('.react-flow__node').filter({ hasText: 'Agent' }).first();
  const agentId = await agentNode.getAttribute('data-id');
  assert.ok(agentId);
  await agentNode.click();
  await p.locator('.studio-card-tabs').getByRole('tab', { name: '属性', exact: true }).click();
  await p.getByRole('combobox', { name: '角色模板', exact: true }).click();
  await p.getByRole('option', { name: '只读审查者 B', exact: true }).click();
  const nodePort = (id: string, port: string) =>
    p.locator(`.react-flow__node[data-id="${id}"] .react-flow__handle[data-handleid="${port}"]`);
  assert.equal(await nodePort(agentId,'verdict').count(),0);
  await p.locator('.studio-card-tabs').getByRole('tab',{name:'节点',exact:true}).click();
  await p.locator('.studio-node-item').filter({hasText:'文本模板'}).first().click();
  await p.getByRole('button',{name:'适应全图',exact:true}).click();
  const templateId=await p.locator('.react-flow__node[data-id^="template-"]').getAttribute('data-id');
  await nodePort('start','value').dragTo(nodePort(agentId,'task'));
  await nodePort(agentId,'text').dragTo(nodePort(templateId!,'value').first());
  await p.waitForFunction(()=>document.querySelectorAll('.react-flow__edge').length===3);
  await p.locator('.studio-actions').getByRole('button', { name: /^保存\*?$/ }).click();
  await p.getByText(/^画布已保存$/).waitFor({ timeout: 10000 });
  const flowFile = JSON.parse(
    readFileSync(join(projectDir, '.weave', 'workflows', 'main.json'), 'utf8'),
  ) as { value: { graph: { edges: { from: string[]; to: string[] }[] } } };
  const edges = flowFile.value.graph.edges;
  assert.ok(edges.some((edge) => edge.from[0] === agentId && edge.from[1] === 'text'));
  assert.equal(edges.some((edge)=>edge.from[1]==='verdict'),false);

  const graph: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs:[{id:'task',label:'任务',default:'写入记忆'}] } },
      { id: 'a', type: 'memory', config: { name: '共享 A' } },
      { id: 'b', type: 'memory', config: { name: '共享 B' } },
      { id: 'c', type: 'memory', config: { name: '共享 C' } },
      { id: 'worker', type: 'agent', config: { mode:'normal',inputs:[{id:'task',label:'任务'}],definition: { name: '验收角色', systemPrompt: '检查记忆', tools: [] } } },
      { id: 'end', type: 'end', config: { inputs:[{id:'text',label:'正文'}] } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['worker', 'task'] },
      { kind: 'data', from: ['worker', 'text'], to: ['end', 'text'] },
      { kind: 'control', from: 'start', to: 'end' },
      { kind: 'memory', from: ['a', 'write'], to: ['worker', 'memory'] },
      { kind: 'memory', from: ['b', 'readwrite'], to: ['worker', 'memory'] },
      { kind: 'memory', from: ['c', 'read'], to: ['worker', 'memory'] },
    ],
  };
  graph.edges.forEach((e,i)=>e.id='edge-'+i);
  service.projects.createWorkflow(project.id, {
    id: 'memory-review',
    value: { name: '记忆验收', graph },
  });
  const run = await service.startProject(project.id, { workflowId: 'memory-review' });
  const runUrl = url + '/#project/' + project.id + '/run/' + run.runId;
  await p.goto('about:blank');
  await p.goto(runUrl);
  await p.reload();
  await p.locator('.react-flow__node[data-id="worker"]:visible').click({ timeout: 5000 });
  await p.locator('.studio-card-tabs').getByRole('tab', { name: '运行', exact: true }).click({ timeout: 5000 });
  const thinkingGroup = p.locator('.process-tools').filter({ hasText: '正在思考' });
  await thinkingGroup.locator('.process-avatar').waitFor({ timeout: 5000 });
  assert.equal(await thinkingGroup.locator('.process-avatar').innerText(), '验');
  await thinkingGroup.locator('.process-tools-head').click();
  await p.locator('.process-thought button').filter({ hasText: '核对记忆权限' }).click({ timeout: 5000 });
  await p.locator('.process-thought p').filter({ hasText: '核对记忆权限' }).waitFor({ timeout: 5000 });
  finishThinking();
  await service.idle();
  assert.equal(service.snapshot(run.runId).status, 'completed');
  assert.doesNotMatch(JSON.stringify(service.projects.readRun(project.id, run.runId)), /核对记忆权限|本机专属摘要|localThought/);
  assert.doesNotMatch(JSON.stringify(service.trace(run.runId)), /核对记忆权限|localThought/);
  const worker = service.snapshot(run.runId).graph.slots.find(slot => slot.node === 'worker')!;
  const history = JSON.stringify(service.projectRunTrace(project.id, run.runId, 0, 100, worker.id));
  assert.match(history, /核对记忆权限/);
  assert.match(history, /本机专属摘要/);
  await p.goto('about:blank');
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }]) {
    await p.setViewportSize(viewport);
    await p.goto(runUrl);
    await p.evaluate(() => {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith('weave.canvas.')) sessionStorage.removeItem(key);
      }
    });
    await p.reload();
    await p.locator('.studio-snapshot-pane').waitFor();
    await p.getByText(/只读快照 ·/).waitFor();
    // 已结束运行通过深链进入只读快照，不再有独立运行页或“执行画布”页签。
    assert.equal(await p.locator('.run-view').count(), 0);
    assert.equal(await p.getByRole('tab', { name: '执行画布', exact: true }).count(), 0);
    assert.equal(await p.getByRole('tab', { name: '终端', exact: true }).count(), 0);
    assert.equal(await p.getByRole('tab', { name: 'Git', exact: true }).count(), 0);
    assert.equal(await p.getByRole('button', { name: '终止', exact: true }).count(), 0);
    await p.locator('.studio-snapshot-pane .memory-edge').first().waitFor({ state: 'attached' });
    await p.waitForFunction(() => {
      const title = document.querySelector('.studio-snapshot-pane [data-id="start"] .node-card > strong');
      const canvas = title?.closest('.react-flow');
      if (!title || !canvas) return false;
      const bounds = canvas.getBoundingClientRect();
      const { height, left, right, top, bottom } = title.getBoundingClientRect();
      // 只读快照会按可用画布缩放节点；“可见”以标题有正常文字高度且完全落在画布内为准。
      return height >= 8 && left >= bounds.left && right <= bounds.right &&
        top >= bounds.top && bottom <= bounds.bottom;
    });
    await p.locator('.studio-snapshot-pane [data-id="worker"] .node-card > strong').click();
    await p.locator('.studio-card-tabs').getByRole('tab', { name: '运行', exact: true }).click();
    await p.locator('.process-tools-head').filter({ hasText: '思考' }).click({ timeout: 5000 });
    await p.locator('.process-thought button').filter({ hasText: '核对记忆权限' }).click();
    await p.locator('.process-thought p').filter({ hasText: '核对记忆权限' }).waitFor();
    const avatar = p.locator('.process-body .process-avatar').first();
    await avatar.waitFor({ timeout: 5000 });
    assert.equal(await avatar.innerText(), '验');
    const grants = p.locator('.studio-snapshot-pane .memory-edge');
    // 边标签通过 EdgeLabelRenderer 渲染在连线元素之外，文字单独读取，连线点击仍作用于边本身。
    const grantLabels = p.locator('.studio-snapshot-pane .flow-edge-label[data-edge-kind="memory"]');
    assert.equal(await grants.count(), 3);
    assert.deepEqual(await grantLabels.allTextContents(), ['只写', '读写', '只读']);
    assert.equal(await grants.first().locator('.react-flow__edge-path')
      .evaluate((edge) => getComputedStyle(edge).strokeDasharray), '2px, 5px');
    assert.equal(await p.locator('.studio-snapshot-pane .react-flow__edge[data-id="2"] .react-flow__edge-path')
      .evaluate((edge) => getComputedStyle(edge).strokeDasharray), '6px, 4px');
    await p.getByRole('button', { name: '适应全图', exact: true }).click();
    // 连线详情只在侧卡“运行”页展示；侧卡停留在别的页签时先切回运行。
    await p.locator('.studio-card-tabs').getByRole('tab', { name: '运行', exact: true }).click();
    await grants.first().dispatchEvent('click');
    await p.getByRole('heading', { name: '记忆授权', exact: true }).waitFor();
    await p.getByText('访问权限：只写。执行顺序由业务连线决定。', { exact: true }).waitFor();
    await p.locator('.studio-snapshot-pane [data-id="a"]').dblclick();
    const memory = p.getByRole('dialog', { name: '共享 A', exact: true });
    await memory.getByText('验收记忆正文', { exact: true }).waitFor({ state: 'visible' });
    await memory.getByRole('button', { name: '关闭', exact: true }).click();
  }
  assert.deepEqual(errors, []);
  console.log('通过：Agent 角色复制、编辑、提示词预览、重开与正文连线、双视口记忆授权线与非空历史弹窗');
} catch (error) {
  console.error(errors, (await p.locator('body').innerText()).slice(0, 2000));
  throw error;
} finally {
  finishThinking();
  await browser.close();
  server.close();
  await service.close();
  rmSync(root, { recursive: true, force: true });
}
