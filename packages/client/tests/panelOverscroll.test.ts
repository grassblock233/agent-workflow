import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OVERDRAG_COLLAPSE_DISTANCE,
  OVERDRAG_INSET_LIMIT,
  previewPanelOverscroll,
} from '../src/layout/panelOverscroll';

test('面板越界拖拽：最小宽度内不变，越界后宽度按阻尼衰减', () => {
  assert.deepEqual(previewPanelOverscroll(220, 180), {
    width: 220,
    overdrag: 0,
    collapseReady: false,
  });

  const first = previewPanelOverscroll(160, 180);
  const second = previewPanelOverscroll(140, 180);
  assert.equal(first.overdrag, 20);
  assert.equal(second.overdrag, 40);
  assert.ok(first.width < 180 && first.width > 160);
  assert.ok(second.width < first.width);
  assert.ok(180 - second.width < 40);
  assert.ok(second.width >= 180 - OVERDRAG_INSET_LIMIT);
  assert.equal(second.collapseReady, false);
});

test('面板越界拖拽：松开位置达到距离才收起，拖回后取消', () => {
  const before = previewPanelOverscroll(180 - OVERDRAG_COLLAPSE_DISTANCE + 1, 180);
  const at = previewPanelOverscroll(180 - OVERDRAG_COLLAPSE_DISTANCE, 180);
  const beyond = previewPanelOverscroll(-100_000, 180);
  assert.equal(before.collapseReady, false);
  assert.equal(at.collapseReady, true);
  assert.equal(beyond.collapseReady, true);
  assert.ok(beyond.width >= 180 - OVERDRAG_INSET_LIMIT);
  assert.equal(previewPanelOverscroll(181, 180).collapseReady, false);
});
