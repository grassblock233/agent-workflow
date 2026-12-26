import { emptyRepository } from '../fixtures/git';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { answer, call } from '../fixtures/model';
import { environment, reply } from '../fixtures/business';

const fixture = fileURLToPath(new URL('../../packages/mcp-client/tests/fixtures/stdio-server.mjs', import.meta.url));
const counterFixture = fileURLToPath(new URL('../fixtures/mcp-counter.mjs', import.meta.url));
function workflow(template: string) {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
      { id: 'agent', type: 'agent', config: { mode:'normal',inputs:[{id:'task',label:'任务'}], template } },
      { id: 'end', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id: 'e22', kind: 'data', from: ['start', 'task'], to: ['agent', 'task'] },
      { id: 'e23', kind: 'data', from: ['agent', 'text'], to: ['end', 'text'] },
    ],
  } as any;
}
const toolNames = (request: any) => request.tools?.map((tool: any) => tool.name) ?? [];
test('角色按自动模式加载技能正文并暴露固定资源读取工具', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [
    answer('', call('skill', { name: 'code-review' }, 'load')),
    answer('审查完成'),
  ]);
  t.after(() => s.close());
  const skillDir = join(dir, '.agents', 'skills', 'code-review');
  mkdirSync(join(skillDir, 'references'), { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: code-review\ndescription: 审查代码变更\nwhenToUse: 审查实现\n---\n\n先阅读变更与测试。\n',
  );
  writeFileSync(join(skillDir, 'references', 'severity.md'), '分级规则正文');
  const templateId = s.library.publish('agent-templates', {
    name: '技能审查者',
    systemPrompt: '按需加载技能完成审查。',
    tools: [],
    skills: [{ id: 'code-review', source: 'project-agents', mode: 'auto', required: true }],
  }).id;
  const workflowId = s.library.publish('workflows', { name: '技能流程', graph: workflow(templateId) }).id;
  const id = (await s.start({ workspaceId, workflowId })).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'completed', view.reason);
  assert.ok(toolNames(requests[0]).includes('skill'));
  assert.ok(!toolNames(requests[0]).includes('read_skill_resource'));
  assert.match(JSON.stringify(requests[0].messages), /审查代码变更/);
  assert.ok(toolNames(requests[1]).includes('skill'));
  assert.ok(toolNames(requests[1]).includes('read_skill_resource'));
  assert.match(JSON.stringify(requests[1].messages), /先阅读变更与测试/);
  const job = s.load(id);
  const agent = Object.values(job.agents)[0] as any;
  assert.equal(agent.capabilities.skills.loaded.length, 1);
  assert.match(agent.capabilities.skills.bound[0].content, /先阅读变更与测试/);
});
test('MCP 工具按需加载在下一轮出现，并按授权调用一次', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'load')),
    answer('', call('mcp__mock__echo', { text: 'hello' }, 'call')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const applied = await s.capabilities.applyMcp({
    connectionId: 'conn-mcp',
    name: 'mock',
    transport: { type: 'stdio', command: process.execPath, args: [fixture] },
    toolLoading: 'on-demand',
    enabled: false,
  });
  const ws = s.library.current('workspaces', workspaceId);
  s.library.publish(
    'workspaces',
    {
      ...ws.value,
      mcpBindings: { mock: { connectionId: 'conn-mcp', targetDigest: applied.fingerprint } },
      mcpGrants: { mock: { echo: 'allow' } },
    },
    ws.id,
    ws.version,
  );
  await s.capabilities.enableMcp('conn-mcp', 1);
  const templateId = s.library.publish('agent-templates', {
    name: 'MCP 审查者',
    systemPrompt: '按需加载 MCP 工具。',
    tools: [],
    mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
  }).id;
  const workflowId = s.library.publish('workflows', { name: 'MCP 流程', graph: workflow(templateId) }).id;
  const id = (await s.start({ workspaceId, workflowId })).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'completed', view.reason);
  assert.ok(toolNames(requests[0]).includes('mcp__mock__load_tools'));
  assert.ok(!toolNames(requests[0]).includes('mcp__mock__echo'));
  assert.ok(toolNames(requests[1]).includes('mcp__mock__echo'));
  assert.match(JSON.stringify(requests[2].messages), /hello/);
});

test('MCP 审批前不发业务请求，重启后批准只调用一次', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'weave-capability-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { s, root, create, workspaceId, requests } = environment(
    t,
    [
      answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'load')),
      answer('', call('mcp__mock__echo', { text: 'approved' }, 'call')),
      answer('完成'),
    ],
    { stateDir },
  );
  const counter = join(root, 'mcp-counter.log');
  const applied = await s.capabilities.applyMcp({
    connectionId: 'conn-ask',
    name: 'mock',
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [counterFixture],
      env: { MCP_COUNTER: counter },
    },
    toolLoading: 'on-demand',
    enabled: false,
  });
  const ws = s.library.current('workspaces', workspaceId);
  s.library.publish(
    'workspaces',
    {
      ...ws.value,
      mcpBindings: { mock: { connectionId: 'conn-ask', targetDigest: applied.fingerprint } },
      mcpGrants: { mock: { echo: 'ask' } },
    },
    ws.id,
    ws.version,
  );
  await s.capabilities.enableMcp('conn-ask', 1);
  const templateId = s.library.publish('agent-templates', {
    name: 'MCP 审批者',
    systemPrompt: '调用 MCP 工具。',
    tools: [],
    mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
  }).id;
  const workflowId = s.library.publish('workflows', { name: '审批流程', graph: workflow(templateId) }).id;
  const id = (await s.start({ workspaceId, workflowId })).id;
  await s.idle();
  const waiting = s.snapshot(id);
  assert.equal(waiting.status, 'waiting');
  const approval = waiting.interactions.find((item) => item.kind === 'approval');
  assert.ok(approval);
  const { readFileSync, existsSync } = await import('node:fs');
  assert.equal(existsSync(counter), false);
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  await next.idle();
  assert.equal(next.snapshot(id).interactions.find((item) => item.kind === 'approval')?.status, 'Pending');
  const { reply } = await import('../fixtures/business');
  reply(next, next.snapshot(id).interactions.find((item) => item.kind === 'approval')!, '允许');
  await next.idle();
  const done = next.snapshot(id);
  assert.equal(done.status, 'completed', done.reason);
  assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1);
  assert.equal(done.interactions.filter((item) => item.kind === 'approval').length, 1);
  assert.match(JSON.stringify(requests.at(-1)?.messages ?? []), /approved/);
});
test('审批等待期间撤权后不发送业务请求', async (t) => {
  const { s, root, workspaceId, requests } = environment(t, [
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__write_note'] }, 'load')),
    answer('', call('mcp__mock__write_note', { text: 'blocked' }, 'call')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const counter = join(root, 'mcp-counter.log');
  const applied = await s.capabilities.applyMcp({
    connectionId: 'conn-revoke',
    name: 'mock',
    transport: { type: 'stdio', command: process.execPath, args: [counterFixture], env: { MCP_COUNTER: counter } },
    toolLoading: 'on-demand',
    enabled: false,
  });
  const ws = s.library.current('workspaces', workspaceId);
  s.library.publish(
    'workspaces',
    {
      ...ws.value,
      mcpBindings: { mock: { connectionId: 'conn-revoke', targetDigest: applied.fingerprint } },
      mcpGrants: { mock: { write_note: 'ask' } },
    },
    ws.id,
    ws.version,
  );
  await s.capabilities.enableMcp('conn-revoke', 1);
  const templateId = s.library.publish('agent-templates', {
    name: 'MCP 撤权者',
    systemPrompt: '调用 MCP 工具。',
    tools: [],
    mcp: [{ serverId: 'mock', tools: ['write_note'], loading: 'on-demand', required: true }],
  }).id;
  const workflowId = s.library.publish('workflows', { name: '撤权流程', graph: workflow(templateId) }).id;
  const id = (await s.start({ workspaceId, workflowId })).id;
  await s.idle();
  const approval = s.snapshot(id).interactions.find((item) => item.kind === 'approval');
  assert.ok(approval);
  const current = s.library.current('workspaces', workspaceId);
  s.library.publish(
    'workspaces',
    { ...current.value, mcpGrants: { mock: { write_note: 'deny' } } },
    current.id,
    current.version,
  );
  const { reply } = await import('../fixtures/business');
  reply(s, approval, '允许');
  await s.idle();
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(counter), false);
  assert.match(JSON.stringify(requests.at(-1)?.messages ?? []), /TOOL_REVOKED|FORBIDDEN|完成/);
});

test('运行固定技能正文，编辑后旧运行仍读旧资源、新运行读取新版本', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [
    answer('', call('skill', { name: 'code-review' }, 'load')),
    answer('', call('ask_user', { questions: [{ type: 'text', question: '暂停' }] }, 'pause')),
    answer('', call('read_skill_resource', { name: 'code-review', path: 'references/severity.md' }, 'read-old')),
    answer('完成'),
    answer('', call('skill', { name: 'code-review' }, 'load-new')),
    answer('', call('read_skill_resource', { name: 'code-review', path: 'references/severity.md' }, 'read-new')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const skillDir = join(dir, '.agents', 'skills', 'code-review');
  mkdirSync(join(skillDir, 'references'), { recursive: true });
  const write = (body: string, severity: string) => {
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: code-review\ndescription: 审查代码变更\n---\n\n' + body + '\n',
    );
    writeFileSync(join(skillDir, 'references', 'severity.md'), severity);
  };
  write('旧正文', '旧分级规则');
  const templateId = s.library.publish('agent-templates', {
    name: '固定技能审查者',
    systemPrompt: '完成审查。',
    tools: ['ask_user'],
    skills: [{ id: 'code-review', source: 'project-agents', mode: 'auto', required: true }],
  }).id;
  const workflowId = s.library.publish('workflows', { name: '固定技能流程', graph: workflow(templateId) }).id;
  const first = (await s.start({ workspaceId, workflowId })).id;
  await s.idle();
  const q = s.snapshot(first).interactions.find((item) => item.kind === 'business');
  assert.ok(q);
  write('新正文', '新分级规则');
  const { reply } = await import('../fixtures/business');
  reply(s, q, '继续');
  await s.idle();
  assert.equal(s.snapshot(first).status, 'completed', s.snapshot(first).reason);
  assert.match(JSON.stringify(requests.at(-1)?.messages ?? []), /旧分级规则/);
  assert.ok(!JSON.stringify(requests.at(-1)?.messages ?? []).includes('新分级规则'));
  const second = (await s.start({ workspaceId, workflowId })).id;
  await s.idle();
  assert.equal(s.snapshot(second).status, 'completed', s.snapshot(second).reason);
  assert.match(JSON.stringify(requests.at(-1)?.messages ?? []), /新分级规则/);
});
test('必需的手动技能未选择时阻止启动，显式选择后首轮交付正文', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [answer('完成'), answer('完成')]);
  t.after(() => s.close());
  const skillDir = join(dir, '.agents', 'skills', 'release-check');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: release-check\ndescription: 发布前检查\nuser-invocable: true\ndisable-model-invocation: true\n---\n\n逐项核对发布清单。\n',
  );
  const templateId = s.library.publish('agent-templates', {
    name: '手动技能角色',
    systemPrompt: '执行发布检查。',
    tools: [],
    skills: [{ id: 'release-check', source: 'project-agents', mode: 'manual', required: true }],
  }).id;
  const workflowId = s.library.publish('workflows', { name: '手动技能流程', graph: workflow(templateId) }).id;
  const missing = (await s.start({ workspaceId, workflowId })).id;
  await s.idle();
  assert.equal(s.snapshot(missing).status, 'failed');
  assert.match(s.snapshot(missing).reason ?? '', /SKILL_SELECTION_REQUIRED/);
  const selected = (await s.start({
    workspaceId,
    workflowId,
    skillSelections: [{ nodeId: 'agent', source: 'project-agents', id: 'release-check' }],
  })).id;
  await s.idle();
  const view = s.snapshot(selected);
  assert.equal(view.status, 'completed', view.reason);
  assert.match(JSON.stringify(requests[0]?.messages ?? []), /逐项核对发布清单/);
  assert.ok(!toolNames(requests[0]).includes('skill'));
});

test('能力库 HTTP 接口可管理技能、MCP 配置、探测、启停与凭据', async (t) => {
  const { createHttp } = await import('@weave/http');
  const { s, workspaceId } = environment(t, []);
  t.after(() => s.close());
  const server = createHttp(s).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1/`;
  const session = await fetch(base + 'session');
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const { csrf } = await session.json();
  const request = (method: string, route: string, body?: object) =>
    fetch(base + route, {
      method,
      headers: {
        Cookie: cookie,
        'X-Weave-CSRF': csrf,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const json = async (response: Response) => {
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  };
  await json(await request('POST', `projects/${workspaceId}/library/skills/scan`));
  const created = await json(
    await request('POST', `projects/${workspaceId}/library/skills`, {
      source: 'project',
      id: 'http-review',
      content: '---\nname: http-review\ndescription: 接口创建的技能\n---\n\n第一版正文\n',
    }),
  );
  assert.equal(created.id, 'http-review');
  assert.equal(created.source, 'project');
  const list = await json(await request('GET', `projects/${workspaceId}/library/skills`));
  assert.ok(list.items.some((item: any) => item.id === 'http-review'));
  const detail = await json(await request('GET', `projects/${workspaceId}/library/skills/${created.skillKey}`));
  assert.match(detail.content, /第一版正文/);
  const edited = await json(
    await request('PUT', `projects/${workspaceId}/library/skills/${created.skillKey}`, {
      expectedDigest: created.digest,
      content: '---\nname: http-review\ndescription: 接口创建的技能\n---\n\n第二版正文\n',
    }),
  );
  assert.notEqual(edited.digest, created.digest);
  const conflict = await request('PUT', `projects/${workspaceId}/library/skills/${created.skillKey}`, {
    expectedDigest: created.digest,
    content: '---\nname: http-review\ndescription: 接口创建的技能\n---\n\n第三版\n',
  });
  assert.equal(conflict.status, 409);
  const file = await json(
    await request('GET', `projects/${workspaceId}/library/skills/${created.skillKey}/file?path=SKILL.md`),
  );
  assert.match(file.text, /第二版正文/);
  const removed = await json(
    await request('DELETE', `projects/${workspaceId}/library/skills/${created.skillKey}`, {
      expectedDigest: edited.digest,
    }),
  );
  assert.equal(removed.removed, true);

  const roots = await json(await request('GET', 'skill-roots'));
  const changedRoots = await json(
    await request('PUT', 'skill-roots', { expectedVersion: roots.version, roots: [] }),
  );
  assert.equal(changedRoots.version, roots.version + 1);

  const config = {
    connectionId: 'conn-http',
    name: 'mock',
    transport: { type: 'stdio', command: process.execPath, args: [fixture] },
    toolLoading: 'on-demand',
    enabled: false,
  };
  const saved = await json(await request('POST', 'mcp/servers', { value: config }));
  assert.equal(saved.config.version, 1);
  const servers = await json(await request('GET', 'mcp/servers'));
  assert.ok(servers.servers.some((entry: any) => entry.connectionId === 'conn-http'));
  const probed = (await request('POST', 'mcp/servers/probe', { draft: config, confirmed: true })).status;
  assert.equal(probed, 202);
  const probeList = await json(await request('GET', 'mcp/servers'));
  assert.equal(probeList.servers.length, 1);
  const enableResponse = await request('POST', 'mcp/servers/conn-http/enable', {
    expectedVersion: 1,
    confirmed: true,
  });
  assert.equal(enableResponse.status, 202);
  const enableOp = await enableResponse.json();
  const wait = async (operationId: string) => {
    for (let i = 0; i < 200; i++) {
      const status = await json(await request('GET', `mcp/operations/${operationId}`));
      if (status.status !== 'running') return status;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw Error('operation timeout');
  };
  const completed = await wait(enableOp.operationId);
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  const tools = await json(await request('GET', 'mcp/servers/conn-http/tools'));
  assert.ok(tools.tools.some((tool: any) => tool.rawName === 'echo'));
  const credential = await json(
    await request('PUT', 'mcp/credentials/token', { secret: 'secret-value', expectedVersion: 0 }),
  );
  assert.equal(credential.configured, true);
  const credentials = await json(await request('GET', 'mcp/credentials'));
  assert.ok(credentials.credentials.some((entry: any) => entry.ref === 'token' && entry.configured));
  assert.ok(!JSON.stringify(credentials).includes('secret-value'));
  const deleted = await json(
    await request('DELETE', 'mcp/credentials/token?expectedVersion=1'),
  );
  assert.equal(deleted.configured, false);
});

test('工程缺失依赖与提示词预览报告能力绑定问题', async (t) => {
  const { s } = environment(t, []);
  t.after(() => s.close());
  const projectDir = mkdtempSync(join(tmpdir(), 'weave-cap-project-'));
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));
  const project = s.projects.create({ name: '能力工程', path: projectDir });
  const workspaceId = project.id;
  const skillDir = join(projectDir, '.agents', 'skills', 'ready-skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: ready-skill\ndescription: 可用技能\n---\n\n正文\n',
  );
  s.projects.createAgent(workspaceId, {
    id: 'missing-skill-role',
    value: {
      name: '缺失技能角色',
      systemPrompt: '处理任务。',
      tools: [],
      skills: [{ id: 'not-there', source: 'project-agents', mode: 'auto', required: true }],
    },
  });
  const info = await s.augmentProjectInfo(s.projects.info(workspaceId));
  const missing = info.missing.find((entry) => entry.kind === 'skill');
  assert.ok(missing);
  assert.equal(missing.id, 'project-agents/not-there');
  assert.equal(missing.roleId, 'missing-skill-role');
  assert.equal(missing.required, true);
  const preview = await s.previewPrompt(workspaceId, {
    definition: {
      name: '预览角色',
      systemPrompt: '处理任务。',
      tools: [],
      skills: [
        { id: 'ready-skill', source: 'project-agents', mode: 'auto', required: true },
        { id: 'not-there', source: 'project-agents', mode: 'manual', required: true },
      ],
      mcp: [{ serverId: 'absent', tools: ['echo'], loading: 'on-demand', required: true }],
    },
  });
  assert.ok((preview.skillCatalog as any).items.some((item: any) => item.id === 'ready-skill'));
  assert.ok(preview.initialTools?.includes('skill'));
  assert.ok(preview.mcpCatalog);
  assert.ok(preview.warnings.some((warning) => warning.includes('not-there')));
  assert.ok(preview.warnings.some((warning) => warning.includes('absent')));
  assert.equal(typeof preview.estimatedInput, 'number');
  assert.equal(typeof preview.catalogRevision, 'string');
  const selected = await s.previewPrompt(workspaceId, {
    definition: {
      name: '手动技能预览',
      systemPrompt: '处理任务。',
      tools: [],
      skills: [{ id: 'ready-skill', source: 'project-agents', mode: 'manual', required: true }],
    },
    skillSelections: [{ nodeId: 'agent', source: 'project-agents', id: 'ready-skill' }],
  });
  assert.equal(selected.fixedSkills?.length, 1);
  assert.match(selected.fixedSkills?.[0]?.content ?? '', /正文/);
  assert.ok(!selected.warnings.some((warning) => warning.includes('手动技能')));
});

test('工程迁移清除 MCP 绑定与授权但保留技能禁用项', async (t) => {
  const { s } = environment(t, []);
  t.after(() => s.close());
  const projectDir = mkdtempSync(join(tmpdir(), 'weave-cap-move-'));
  const targetDir = mkdtempSync(join(tmpdir(), 'weave-cap-move-to-'));
  t.after(() => {
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(targetDir, { recursive: true, force: true });
  });
  const project = s.projects.create({ name: '迁移工程', path: projectDir });
  const ws = s.library.current('workspaces', project.id);
  const updated = s.library.publish(
    'workspaces',
    {
      ...ws.value,
      disabledSkills: [{ source: 'project', id: 'blocked-skill' }],
      mcpBindings: { mock: { connectionId: 'conn-1', targetDigest: 'digest-1' } },
      mcpGrants: { mock: { echo: 'allow' } },
      readOnlyMcpExceptions: [{ serverId: 'mock', targetDigest: 'digest-1' }],
    },
    ws.id,
    ws.version,
  );
  s.projects.move(project.id, targetDir, updated.version);
  const moved = s.library.current('workspaces', project.id).value;
  assert.deepEqual(moved.mcpBindings, {});
  assert.deepEqual(moved.mcpGrants, {});
  assert.deepEqual(moved.readOnlyMcpExceptions, []);
  assert.deepEqual(moved.disabledSkills, [{ source: 'project', id: 'blocked-skill' }]);
});
test('删除被角色引用的技能返回 RESOURCE_REFERENCED', async (t) => {
  const { s } = environment(t, []);
  t.after(() => s.close());
  const projectDir = mkdtempSync(join(tmpdir(), 'weave-cap-delete-'));
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));
  const project = s.projects.create({ name: '引用工程', path: projectDir });
  const created = await s.capabilities.createSkill(project.id, {
    source: 'project',
    id: 'review',
    content: '---\nname: review\ndescription: 审查\n---\n\n正文\n',
  });
  assert.ok(created.digest);
  s.projects.createAgent(project.id, {
    id: 'reviewer',
    value: {
      name: '审查角色',
      systemPrompt: '审查。',
      tools: [],
      skills: [{ id: 'review', source: 'project', mode: 'auto', required: true }],
    },
  });
  await assert.rejects(
    () => s.capabilities.deleteSkill(project.id, created.skillKey, created.digest),
    /RESOURCE_REFERENCED/,
  );
});
test('预检和校验不启动 MCP 进程', async (t) => {
  const { s } = environment(t, []);
  t.after(() => s.close());
  const projectDir = mkdtempSync(join(tmpdir(), 'weave-cap-preflight-'));
  const marker = join(projectDir, 'mcp-started.log');
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));
  const project = s.projects.create({ name: '预检工程', path: projectDir });
  emptyRepository(project.path);
  const applied = s.capabilities.mcp.apply(
    {
      connectionId: 'conn-pre',
      name: 'mock',
      transport: {
        type: 'stdio',
        command: process.execPath,
        args: [counterFixture],
        env: { MCP_MARKER: marker },
      },
      toolLoading: 'on-demand',
      enabled: true,
    },
    { connect: false },
  );
  await applied;
  const ws = s.library.current('workspaces', project.id);
  const fingerprint = s.capabilities.mcpFingerprint('conn-pre')!;
  s.library.publish(
    'workspaces',
    {
      ...ws.value,
      mcpBindings: { mock: { connectionId: 'conn-pre', targetDigest: fingerprint } },
      mcpGrants: { mock: { echo: 'allow' } },
    },
    ws.id,
    ws.version,
  );
  const result = await s.capabilities.preflight(
    {
      name: '预检角色',
      systemPrompt: '调用工具。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
    project.id,
    'agent',
  );
  assert.equal(result.ok, false);
  assert.equal(result.ok ? '' : result.code, 'MCP_CATALOG_INCOMPLETE');
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(marker), false);
});

test('工程运行镜像只保留能力摘要，不复制固定技能正文', async (t) => {
  const { s } = environment(t, [
    answer('', call('skill', { name: 'mirror-skill' }, 'load')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'weave-cap-mirror-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = s.projects.create({ name: '镜像工程', path: dir });
  emptyRepository(project.path);
  const skillDir = join(dir, '.agents', 'skills', 'mirror-skill');
  mkdirSync(skillDir, { recursive: true });
  const secret = 'MIRROR-ONLY-SECRET-9f2c7a41';
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: mirror-skill\ndescription: 镜像检查\n---\n\n' + secret + '\n',
  );
  s.projects.createAgent(project.id, {
    id: 'mirror-role',
    value: {
      name: '镜像角色',
      systemPrompt: '处理任务。',
      tools: [],
      skills: [{ id: 'mirror-skill', source: 'project-agents', mode: 'auto', required: true }],
    },
  });
  const flow = s.projects.createWorkflow(project.id, {
    id: 'mirror-flow',
    value: { name: '镜像流程', graph: workflow('mirror-role') },
  });
  const run = await s.startProject(project.id, {
    workflowId: flow.id,
  });
  await s.idle();
  const raw = readFileSync(join(dir, '.weave', 'runs', run.id + '.json'), 'utf8');
  assert.doesNotMatch(raw, /MIRROR-ONLY-SECRET/);
  assert.match(raw, /"id":"mirror-skill"|"id": "mirror-skill"/);
  const view = s.snapshot(run.id);
  assert.ok(view.capabilityState?.some((entry) => entry.skills.some((skill) => skill.id === 'mirror-skill')));
});

test('运行镜像不复制 MCP 原始参数/结果与短技能正文', async (t) => {
  const { s } = environment(t, [
    answer(
      '',
      call('mcp__mock__echo', { text: 'MIRROR-MCP-RAW-ARG-123' }, 'mcp-call'),
      call('skill', { name: 'short-skill' }, 'short-load'),
    ),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'weave-cap-mirror-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = s.projects.create({ name: '镜像 MCP 工程', path: dir });
  emptyRepository(project.path);
  const skillDir = join(dir, '.agents', 'skills', 'short-skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: short-skill\ndescription: 短技能\n---\n\n短技能正文\n',
  );
  const applied = await s.capabilities.applyMcp({
    connectionId: 'conn-mirror',
    name: 'mock',
    transport: { type: 'stdio', command: process.execPath, args: [fixture] },
    toolLoading: 'on-demand',
    enabled: false,
  });
  const ws = s.library.current('workspaces', project.id);
  s.library.publish(
    'workspaces',
    {
      ...ws.value,
      mcpBindings: { mock: { connectionId: 'conn-mirror', targetDigest: applied.fingerprint } },
      mcpGrants: { mock: { echo: 'ask' } },
    },
    ws.id,
    ws.version,
  );
  await s.capabilities.enableMcp('conn-mirror', 1);
  s.projects.createAgent(project.id, {
    id: 'mirror-mcp-role',
    value: {
      name: '镜像 MCP 角色',
      systemPrompt: '使用技能和外部工具。',
      tools: [],
      skills: [{ id: 'short-skill', source: 'project-agents', mode: 'auto', required: true }],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'direct', required: true }],
    },
  });
  const flow = s.projects.createWorkflow(project.id, {
    id: 'mirror-mcp-flow',
    value: { name: '镜像 MCP 流程', graph: workflow('mirror-mcp-role') },
  });
  const run = await s.startProject(project.id, {
    workflowId: flow.id,
  });
  await s.idle();
  const waiting = s.snapshot(run.id);
  assert.equal(waiting.status, 'waiting', waiting.reason);
  const approval = waiting.interactions.find(
    (item) => item.status === 'Pending' && item.kind === 'approval',
  );
  assert.ok(approval);
  const pendingMirror = readFileSync(join(dir, '.weave', 'runs', run.id + '.json'), 'utf8');
  assert.doesNotMatch(pendingMirror, /MIRROR-MCP-RAW-ARG-123/);
  assert.match(pendingMirror, /"arguments":\{\"omitted\":true\}/);
  reply(s, approval!, '允许');
  await s.idle();
  const view = s.snapshot(run.id);
  assert.equal(view.status, 'completed', view.reason);
  const raw = readFileSync(join(dir, '.weave', 'runs', run.id + '.json'), 'utf8');
  assert.doesNotMatch(raw, /MIRROR-MCP-RAW-ARG-123/);
  assert.doesNotMatch(raw, /短技能正文/);
  assert.match(raw, /mcp__mock__echo/);
  assert.match(raw, /short-skill/);
});

test('MCP 调用结果未知时进入外部效果核对而不是可重试错误', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'load')),
    answer('', call('mcp__mock__echo', { text: 'lost-response' }, 'echo-unknown')),
    answer('', call('mcp__mock__echo', { text: 'lost-response' }, 'echo-again')),
    answer('外部调用未验证'),
  ]);
  t.after(() => s.close());
  const applied = await s.capabilities.applyMcp({
    connectionId: 'conn-unknown',
    name: 'mock',
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [fixture],
      env: { MCP_MOCK_PROFILE: 'drop-after-call' },
    },
    toolLoading: 'on-demand',
    toolCallTimeoutMs: 500,
    enabled: false,
  });
  const ws = s.library.current('workspaces', workspaceId);
  s.library.publish(
    'workspaces',
    {
      ...ws.value,
      mcpBindings: { mock: { connectionId: 'conn-unknown', targetDigest: applied.fingerprint } },
      mcpGrants: { mock: { echo: 'allow' } },
    },
    ws.id,
    ws.version,
  );
  await s.capabilities.enableMcp('conn-unknown', 1);
  const templateId = s.library.publish('agent-templates', {
    name: '未知结果角色',
    systemPrompt: '调用外部工具。',
    tools: [],
    mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
  }).id;
  const workflowId = s.library.publish('workflows', { name: '未知结果流程', graph: workflow(templateId) }).id;
  const id = (await s.start({ workspaceId, workflowId })).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'waiting', view.reason);
  const operation = view.operations.find((item) => item.kind === 'mcp');
  assert.ok(operation);
  assert.equal(operation.status, 'unknown');
  assert.ok(
    view.interactions.some(
      (item) => item.status === 'Pending' && item.kind === 'reconciliation',
    ),
  );
  const job = s.load(id) as unknown as {
    operations: Record<string, { evidence?: unknown }>;
    agents: Record<string, { invocations: { requests: { batch?: { entries: any[] } }[] }[] }>;
  };
  assert.equal(job.operations[operation.id]?.evidence, undefined);
  const entry = Object.values(job.agents)
    .flatMap((agent) => agent.invocations)
    .flatMap((invocation) => invocation.requests)
    .flatMap((request) => request.batch?.entries ?? [])
    .find((item) => item.call?.name === 'mcp__mock__echo');
  assert.equal(entry?.result?.wait?.kind, 'reconciliation');
  const pending = view.interactions.find(i => i.kind === 'reconciliation')!;
  assert.deepEqual(pending.questions[0].options.map(o => o.label), ['重新核对', '跳过', '终止']);
  reply(s, pending, '跳过');
  await s.idle();
  const final = s.snapshot(id);
  assert.equal(final.status, 'completed', final.reason);
  assert.equal(final.operations.filter(o => o.kind === 'mcp').length, 1);
  assert.equal(final.operations[0].status, 'unknown');
  assert.equal(final.operations[0].decisions?.[0].action, 'skip');
  assert.equal(final.operations[0].evidence, undefined);
  assert.match(JSON.stringify(s.load(id).agents), /MCP_EFFECT_UNKNOWN/);
});

test('技能引用检查按当前角色与工作流节点统计，旧版本节点被拒绝', async (t) => {
  const { s, dir } = environment(t, []);
  t.after(() => s.close());
  const projectDir = join(dir, 'pinned-project');
  mkdirSync(projectDir, { recursive: true });
  const project = s.projects.create({ name: '固定版本工程', path: projectDir });
  const workspaceId = project.id;
  const skill = await s.capabilities.createSkill(project.id, {
    source: 'project',
    id: 'pinned-skill',
    content: '---\nname: pinned-skill\ndescription: 固定版本引用\n---\n\n正文\n',
  });
  const first = s.library.publish(
    'agent-templates',
    {
      name: '固定版本角色',
      systemPrompt: '使用技能。',
      tools: [],
      skills: [{ id: 'pinned-skill', source: 'project', mode: 'auto', required: true }],
    },
    'pinned-role',
  );
  // The current role still uses the skill after an edit; no history is consulted.
  s.library.publish(
    'agent-templates',
    {
      name: '固定版本角色',
      systemPrompt: '仍然使用技能。',
      tools: [],
      skills: [{ id: 'pinned-skill', source: 'project', mode: 'auto', required: true }],
    },
    'pinned-role',
    first.version,
  );
  assert.throws(
    () =>
      s.projects.createWorkflow(project.id, {
        id: 'versioned-flow',
        value: {
          name: '旧版本流程',
          graph: {
            nodes: [
              { id: 'start', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
              {
                id: 'agent',
                type: 'agent',
                config: { mode:'normal',inputs:[{id:'task',label:'任务'}], template: 'pinned-role', version: first.version },
              },
              { id: 'end', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
            ],
            edges: [
              { id: 'e823', kind: 'data', from: ['start', 'task'], to: ['agent', 'task'] },
              { id: 'e824', kind: 'data', from: ['agent', 'text'], to: ['end', 'text'] },
            ],
          },
        },
      }),
    /INVALID_FIELD version/,
  );
  s.projects.createWorkflow(project.id, {
    id: 'current-flow',
    value: {
      name: '固定版本流程',
      graph: {
        nodes: [
          { id: 'start', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
          { id: 'agent', type: 'agent', config: { mode:'normal',inputs:[{id:'task',label:'任务'}], template: 'pinned-role' } },
          { id: 'end', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
        ],
        edges: [
          { id: 'e842', kind: 'data', from: ['start', 'task'], to: ['agent', 'task'] },
          { id: 'e843', kind: 'data', from: ['agent', 'text'], to: ['end', 'text'] },
        ],
      },
    },
  });
  const references = await s.skillReferences(workspaceId, 'project', 'pinned-skill');
  assert.deepEqual(references.roles, [
    { scope: 'global', agentId: 'pinned-role', name: '固定版本角色' },
  ]);
  assert.equal('roleVersions' in references, false);
  assert.ok(
    references.nodes.some(
      (node) => node.template === 'pinned-role' && !('version' in node),
    ),
  );
  await assert.rejects(
    () => s.capabilities.deleteSkill(workspaceId, skill.skillKey, skill.digest),
    /RESOURCE_REFERENCED/,
  );
  // Removing the current skill binding releases the reference; old versions are not counted.
  s.library.publish(
    'agent-templates',
    { name: '固定版本角色', systemPrompt: '不再使用技能。', tools: [] },
    'pinned-role',
    first.version + 1,
  );
  const released = await s.skillReferences(workspaceId, 'project', 'pinned-skill');
  assert.deepEqual(released.roles, []);
  assert.deepEqual(released.nodes, []);
  assert.equal(
    (await s.capabilities.deleteSkill(workspaceId, skill.skillKey, skill.digest)).removed,
    true,
  );
});
