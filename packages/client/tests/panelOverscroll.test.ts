import assert from 'node:assert/strict';
import test from 'node:test';
import { sidebarSnap } from '../src/layout/panelOverscroll';

test('缩到最小宽度后多拖 68px 收起，回拉时忽略小幅抖动', () => {
  const snap = (width: number) => sidebarSnap(width, 180, false, 228);
  assert.equal(snap(180).collapsed, false);
  assert.equal(snap(113).collapsed, false);
  assert.deepEqual(snap(112), { collapsed: true, anchor: 112 });
  assert.equal(sidebarSnap(155, 180, true, 112).collapsed, true);
  assert.equal(sidebarSnap(156, 180, true, 112).collapsed, false);
});

test('图标栏右拉 44px 展开，继续拖动不会立即收回', () => {
  assert.equal(sidebarSnap(99, 180, true, 56).collapsed, true);
  assert.deepEqual(sidebarSnap(100, 180, true, 56), { collapsed: false, anchor: 100 });
  assert.equal(sidebarSnap(101, 180, false, 100).collapsed, false);
  assert.equal(sidebarSnap(57, 180, false, 100).collapsed, false);
  assert.equal(sidebarSnap(56, 180, false, 100).collapsed, true);
});
