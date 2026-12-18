import assert from 'node:assert/strict';
import test from 'node:test';
import type { Catalog, ProjectInfo } from '@weave/contracts';
import {
  agentScopeLabel,
  filterRuns,
  groupByScope,
  moduleScopeLabel,
  normalizeProviderTest,
  pendingTotal,
  providerTestCategory,
  providerTestFromError,
  providerTestRequestText,
  referenceLabel,
  referenceSummary,
  runStatusGroup,
  versionList,
} from '../src/library/logic';
import {
  mergeProjectCatalog,
} from '../src/projects/logic';

test('合并工程目录：工程角色/工作流覆盖同名全局与内置资源', () => {
  const base = {
    providers: [],
    models: [],
    workspaces: [],
    'agent-templates': [
      { id: 'shared', version: 1, value: { name: '全局角色', systemPrompt: '全局', model: 'default' } },
      { id: 'global-only', version: 1, value: { name: '仅全局', systemPrompt: '全局' } },
    ],
    workflows: [
      { id: 'shared-flow', version: 1, value: { name: '全局流程', graph: { nodes: [], edges: [] } } },
      { id: 'global-flow', version: 1, value: { name: '仅全局流程', graph: { nodes: [], edges: [] } } },
    ],
  } as unknown as Catalog;
  const project = {
    id: 'p1',
    name: '工程',
    path: '/tmp/p1',
    createdAt: '',
    updatedAt: '',
    handoffs: [],
    agents: [
      { id: 'shared', version: 3, value: { name: '工程角色', systemPrompt: '工程', model: 'default' } },
      { id: 'project-only', version: 1, value: { name: '仅工程', systemPrompt: '工程' } },
    ],
    modules: [],
    contexts: [],
    workflows: [
      { id: 'shared-flow', version: 2, value: { name: '工程流程', graph: { nodes: [], edges: [] } } },
      { id: 'project-flow', version: 1, value: { name: '仅工程流程', graph: { nodes: [], edges: [] } } },
    ],
    runs: [],
    missing: [],
    workspaceVersion: 1,
  } as ProjectInfo;
  const merged = mergeProjectCatalog(base, project);
  const agents = merged['agent-templates'];
  assert.equal(agents.find((row) => row.id === 'shared')?.value.name, '工程角色');
  assert.equal(agents.find((row) => row.id === 'shared')?.version, 3);
  assert.equal(agents.filter((row) => row.id === 'shared').length, 1);
  assert.ok(agents.some((row) => row.id === 'project-only'));
  assert.ok(agents.some((row) => row.id === 'global-only'));
  const workflows = merged.workflows;
  assert.equal(workflows.find((row) => row.id === 'shared-flow')?.value.name, '工程流程');
  assert.equal(workflows.filter((row) => row.id === 'shared-flow').length, 1);
  assert.ok(workflows.some((row) => row.id === 'project-flow'));
  assert.ok(workflows.some((row) => row.id === 'global-flow'));
});



test('连接测试结果按后端 code 分类，并展示请求发送情况', () => {
  assert.deepEqual(
    normalizeProviderTest({ ok: true, message: '连接成功', requestSent: true, durationMs: 42 }),
    {
      ok: true,
      category: 'ok',
      label: '连接成功',
      message: '连接成功',
      requestSent: true,
      durationMs: 42,
    },
  );
  assert.equal(
    normalizeProviderTest({
      ok: false,
      code: 'MISSING_CREDENTIAL',
      message: '缺少凭据',
      requestSent: false,
    }).category,
    'credential',
  );
  const table: [string, string][] = [
    ['AUTH_FAILED', 'auth'],
    ['MODEL_OR_ADDRESS_NOT_FOUND', 'model_address'],
    ['ADDRESS_UNREACHABLE', 'address'],
    ['CAPABILITY_MISMATCH', 'capability'],
    ['PROVIDER_ERROR', 'provider'],
  ];
  for (const [code, category] of table) {
    const result = normalizeProviderTest({ ok: false, code, message: '失败', requestSent: true });
    assert.equal(result.category, category);
    assert.equal(result.ok, false);
    assert.equal(result.requestSent, true);
  }
  assert.equal(providerTestCategory('UNKNOWN_CODE', false), 'provider');
  assert.equal(providerTestCategory(undefined, true), 'ok');
  assert.equal(providerTestRequestText(true), '已向供应商发送一次最小模型请求');
  assert.equal(providerTestRequestText(false), '未向供应商发送模型请求');
  assert.equal(providerTestRequestText(undefined), '未提供请求发送情况');

  const missing = providerTestFromError(
    Object.assign(new Error('MISSING_CREDENTIAL'), { code: 'MISSING_CREDENTIAL' }),
  );
  assert.equal(missing.category, 'credential');
  assert.equal(missing.requestSent, false);
  assert.equal(missing.label, '缺少凭据');
  const endpoint = providerTestFromError(
    Object.assign(new Error('ENDPOINT_NOT_FOUND'), { code: 'ENDPOINT_NOT_FOUND' }),
  );
  assert.equal(endpoint.category, 'endpoint');
  assert.equal(endpoint.requestSent, false);
  assert.match(endpoint.message, /尚未提供连接测试接口/);
  const auth = providerTestFromError(Object.assign(new Error('AUTH_FAILED'), { code: 'AUTH_FAILED' }));
  assert.equal(auth.category, 'auth');
  assert.equal(auth.requestSent, true);
  const offline = providerTestFromError(new TypeError('Failed to fetch'));
  assert.equal(offline.category, 'address');
  assert.equal(offline.requestSent, false);
});

test('角色/模块分组、引用摘要与版本列表', () => {
  assert.equal(agentScopeLabel('builtin'), '内置');
  assert.equal(agentScopeLabel('global'), '用户全局');
  assert.equal(agentScopeLabel('project'), '工程专属');
  assert.equal(agentScopeLabel('other'), 'other');
  assert.equal(moduleScopeLabel('builtin'), '内置');
  assert.equal(moduleScopeLabel('project'), '工程专属');
  const groups = groupByScope(
    [
      { scope: 'project', id: 'p' },
      { scope: 'builtin', id: 'b' },
      { scope: 'project', id: 'p2' },
      { scope: 'custom', id: 'x' },
    ],
    ['builtin', 'global', 'project'],
    agentScopeLabel,
  );
  assert.deepEqual(
    groups.map((group) => [group.scope, group.label, group.items.map((item) => item.id)]),
    [
      ['builtin', '内置', ['b']],
      ['project', '工程专属', ['p', 'p2']],
      ['custom', 'custom', ['x']],
    ],
  );
  const reference = {
    workflowId: 'main',
    workflowName: '主流程',
    nodeId: 'agent-1',
    label: '分析员',
    version: 2,
  };
  assert.equal(referenceLabel(reference), '主流程 · 分析员 · 固定 v2');
  assert.equal(referenceSummary([]), '未被工作流引用');
  assert.match(referenceSummary([reference, { workflowId: 'other', nodeId: 'n2' }]), /被 2 处引用/);
  assert.deepEqual(versionList({ version: 2, versions: [1, 2, 3] }), [3, 2, 1]);
  assert.deepEqual(versionList({ version: 4 }), [4]);
});

test('运行过滤与待处理汇总', () => {
  const runs = [
    { id: 'a', status: 'running', pending: 2 },
    { id: 'b', status: 'waiting', pending: 1 },
    { id: 'c', status: 'completed', pending: 0 },
    { id: 'd', status: 'failed', pending: 0 },
    { id: 'e', status: 'cancelled', pending: 0 },
    { id: 'f', status: 'blocked', pending: 0 },
  ];
  assert.equal(runStatusGroup('running'), 'active');
  assert.equal(runStatusGroup('pending'), 'active');
  assert.equal(runStatusGroup('completed'), 'completed');
  assert.equal(runStatusGroup('failed'), 'failed');
  assert.equal(runStatusGroup('blocked'), 'failed');
  assert.equal(runStatusGroup('cancelled'), 'cancelled');
  assert.deepEqual(
    filterRuns(runs, 'active').map((run) => run.id),
    ['a', 'b'],
  );
  assert.deepEqual(
    filterRuns(runs, 'failed').map((run) => run.id),
    ['d', 'f'],
  );
  assert.equal(filterRuns(runs, 'all').length, 6);
  assert.equal(pendingTotal(runs), 3);
  assert.equal(pendingTotal([]), 0);
});
