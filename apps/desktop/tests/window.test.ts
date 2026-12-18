import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateDirectoryHint,
  validateDirectoryPurpose,
  validateFaultAction,
  validateProjectId,
  validateRevealItem,
  validateWindowAction,
  validateWorkflowId,
} from '../src/main/bridge-validation';
import { WindowTable } from '../src/main/window-table';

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
