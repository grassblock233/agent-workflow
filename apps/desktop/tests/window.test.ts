import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateDirectoryHint,
  validateDirectoryPurpose,
  validateEditAction,
  validateExternalUrl,
  validateFaultAction,
  validateMenuAction,
  validateProjectId,
  validateRequestId,
  validateRevealItem,
  validateRunId,
  validateWindowAction,
  validateWorkflowId,
} from '../src/main/bridge-validation';
import { WindowTable } from '../src/main/window-table';
import {
  parseWindowRoute,
  projectPathHash,
  projectRunHash,
  routeFromAppUrl,
  windowRouteHash,
  windowRouteUrl,
} from '../src/main/window-route';

test('窗口表按最近聚焦顺序恢复窗口，移除后回退', () => {
  let time = 0;
  const table = new WindowTable(() => ++time);
  const welcome = table.add({ role: 'welcome', webContentsId: 11 });
  const projectA = table.add({ role: 'project', projectId: 'project-a', webContentsId: 12 });
  const projectB = table.add({ role: 'project', projectId: 'project-b', webContentsId: 13 });
  assert.equal(table.welcome()?.windowId, welcome.windowId);
  assert.equal(table.findProject('project-a')?.windowId, projectA.windowId);
  assert.equal(table.byWebContents(13)?.windowId, projectB.windowId);

  table.focus(projectA.windowId);
  assert.equal(table.resolveActivation()?.windowId, projectA.windowId);
  assert.equal(table.get(projectA.windowId)?.focused, true);
  assert.equal(table.get(projectB.windowId)?.focused, false);

  table.focus(projectB.windowId);
  assert.equal(table.resolveActivation()?.windowId, projectB.windowId);

  table.remove(projectB.windowId);
  assert.equal(table.resolveActivation()?.windowId, projectA.windowId);
  table.remove(projectA.windowId);
  table.remove(welcome.windowId);
  assert.equal(table.resolveActivation(), undefined);
  assert.equal(table.list().length, 0);
});

test('窗口表状态映射包含身份、尺寸状态与聚焦标记', () => {
  const table = new WindowTable();
  const record = table.add({ role: 'project', projectId: 'p1', webContentsId: 7 });
  table.focus(record.windowId);
  table.setState(record.windowId, { minimized: false, maximized: true, fullScreen: false });
  const state = WindowTable.stateOf(record);
  assert.deepEqual(state, {
    windowId: record.windowId,
    role: 'project',
    projectId: 'p1',
    focused: true,
    minimized: false,
    maximized: true,
    fullScreen: false,
  });
  table.blur(record.windowId);
  assert.equal(table.get(record.windowId)?.focused, false);
  assert.equal(table.setState('missing', { minimized: true }), undefined);
});

test('桥接参数只接受枚举与受限标识，拒绝任意对象和无界字符串', () => {
  assert.equal(validateWindowAction('minimize'), 'minimize');
  assert.equal(validateWindowAction('toggleMaximize'), 'toggleMaximize');
  assert.equal(validateWindowAction('requestClose'), 'requestClose');
  assert.equal(validateWindowAction('close'), null);
  assert.equal(validateWindowAction({}), null);

  assert.equal(validateDirectoryPurpose('open-project'), 'open-project');
  assert.equal(validateDirectoryPurpose('shell'), null);
  assert.equal(validateFaultAction('retry'), 'retry');
  assert.equal(validateFaultAction('run'), null);
  assert.equal(validateFaultAction({}), null);

  assert.equal(validateProjectId('project-1'), 'project-1');
  assert.equal(validateProjectId('project/1'), null);
  assert.equal(validateProjectId(''), null);
  assert.equal(validateProjectId('x'.repeat(129)), null);
  assert.equal(validateProjectId(12), null);
  assert.equal(validateWorkflowId(undefined), undefined);
  assert.equal(validateWorkflowId('workflow-1'), 'workflow-1');
  assert.equal(validateWorkflowId(null), null);
  assert.equal(validateWorkflowId('bad id'), null);

  assert.equal(validateDirectoryHint('/tmp/a'), '/tmp/a');
  assert.equal(validateDirectoryHint(''), undefined);
  assert.equal(validateDirectoryHint(7), undefined);
  assert.equal(validateDirectoryHint('/tmp/' + 'a'.repeat(5000)), undefined);
  assert.equal(validateDirectoryHint('/tmp/\u0000x'), undefined);
});

test('显示项校验拒绝未知种类与超长/非法标识', () => {
  assert.deepEqual(validateRevealItem({ kind: 'log' }), { kind: 'log' });
  assert.deepEqual(validateRevealItem({ kind: 'project', projectId: 'p1' }), {
    kind: 'project',
    projectId: 'p1',
  });
  assert.equal(validateRevealItem({ kind: 'unknown' }), null);
  assert.equal(validateRevealItem({ kind: 'run', runId: 'bad id' }), null);
  assert.equal(validateRevealItem({ kind: 'delivery', projectId: 'x'.repeat(129) }), null);
  assert.equal(validateRevealItem(null), null);
  assert.equal(validateRevealItem([]), null);
});

test('窗口表按真实目录去重并按最近聚焦顺序返回窗口', () => {
  let time = 0;
  const table = new WindowTable(() => ++time);
  const welcome = table.add({ role: 'welcome', route: { screen: 'welcome' } });
  const a = table.add({
    role: 'project',
    projectId: 'p1',
    projectPath: '/real/a',
    projectName: '工程甲',
    webContentsId: 21,
  });
  const b = table.add({
    role: 'project',
    projectId: 'p2',
    projectPath: '/real/b',
    projectName: '工程乙',
    webContentsId: 22,
  });
  assert.equal(table.findProject('p1')?.windowId, a.windowId);
  assert.equal(table.findProjectByPath('/real/a')?.windowId, a.windowId);
  assert.equal(table.findProjectByPath('/real/other'), undefined);
  assert.deepEqual(
    table.projectWindows().map((record) => record.projectId),
    ['p1', 'p2'],
  );
  // focusOrder 初始按创建时间倒序（后创建在前）；聚焦后最近在前。
  assert.deepEqual(
    table.recent().map((record) => record.windowId),
    [b.windowId, a.windowId, welcome.windowId],
  );
  table.focus(a.windowId);
  assert.deepEqual(
    table.recent().map((record) => record.windowId),
    [a.windowId, b.windowId, welcome.windowId],
  );
  assert.equal(table.focused()?.windowId, a.windowId);
  table.blur(a.windowId);
  assert.equal(table.focused(), undefined);
  table.update(a.windowId, { projectPath: '/real/moved', projectName: '工程甲改名' });
  assert.equal(table.get(a.windowId)?.projectPath, '/real/moved');
  assert.equal(table.get(a.windowId)?.projectName, '工程甲改名');
  table.setRoute(a.windowId, { screen: 'project', projectId: 'p1', view: 'run', runId: 'r1' });
  assert.deepEqual(table.get(a.windowId)?.route, {
    screen: 'project',
    projectId: 'p1',
    view: 'run',
    runId: 'r1',
  });
  assert.equal(table.update('missing', { projectName: 'x' }), undefined);
});

test('窗口路由与客户端 hash 格式一致，欢迎页不带 hash', () => {
  assert.deepEqual(parseWindowRoute(''), { screen: 'welcome' });
  assert.deepEqual(parseWindowRoute('#welcome'), { screen: 'welcome' });
  assert.deepEqual(parseWindowRoute('#project/p1'), {
    screen: 'project',
    projectId: 'p1',
    view: 'workflow',
  });
  assert.deepEqual(parseWindowRoute('#project/p1/workflow/w1'), {
    screen: 'project',
    projectId: 'p1',
    workflowId: 'w1',
    view: 'workflow',
  });
  assert.deepEqual(parseWindowRoute('#project/p1/run/r1'), {
    screen: 'project',
    projectId: 'p1',
    view: 'run',
    runId: 'r1',
  });
  assert.deepEqual(parseWindowRoute('#project/p1/templates'), {
    screen: 'project', projectId: 'p1', view: 'templates',
  });
  assert.deepEqual(parseWindowRoute('#project/p1/settings'), {
    screen: 'project',
    projectId: 'p1',
    view: 'settings',
  });
  assert.deepEqual(parseWindowRoute('#unknown'), { screen: 'welcome' });
  assert.equal(projectPathHash('p1', 'w1'), 'project/p1/workflow/w1');
  assert.equal(projectRunHash('p1', 'r1'), 'project/p1/run/r1');
  assert.equal(windowRouteHash({ screen: 'welcome' }), '');
  assert.equal(
    windowRouteUrl({ screen: 'project', projectId: 'p1', workflowId: 'w1' }),
    'weave-app://app/#project/p1/workflow/w1',
  );
  assert.equal(windowRouteUrl({ screen: 'welcome' }), 'weave-app://app/');
  assert.deepEqual(routeFromAppUrl('weave-app://app/#project/p1/run/r1'), {
    screen: 'project',
    projectId: 'p1',
    view: 'run',
    runId: 'r1',
  });
  assert.deepEqual(routeFromAppUrl('not a url'), { screen: 'welcome' });
});

test('菜单、编辑与外部链接校验拒绝未知枚举与危险地址', () => {
  assert.equal(validateEditAction('undo'), 'undo');
  assert.equal(validateEditAction('selectAll'), 'selectAll');
  assert.equal(validateEditAction('insertText'), null);
  assert.equal(validateMenuAction('save'), 'save');
  assert.equal(validateMenuAction('toggle-sidebar'), 'toggle-sidebar');
  assert.equal(validateMenuAction('open-devtools'), null);
  assert.equal(validateRequestId('request-1'), 'request-1');
  assert.equal(validateRequestId('bad id'), null);
  assert.equal(validateRequestId(null), null);
  assert.equal(validateRunId('run-1'), 'run-1');
  assert.equal(validateRunId(''), null);
  assert.equal(validateExternalUrl('https://example.com/docs?q=1'), 'https://example.com/docs?q=1');
  assert.equal(validateExternalUrl('http://example.com/'), 'http://example.com/');
  for (const url of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,hi',
    'https://user:pass@example.com/',
    'ftp://example.com/',
    ' https://example.com/',
    'https://example.com/\u0000',
    'not a url',
    '',
  ]) {
    assert.equal(validateExternalUrl(url), null, url);
  }
});
