import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { activityPreview, processRows, splitReply } from '../src/run/processWindow';
import { ToolActivityList } from '../src/run/ProcessView';
import { loadTraceRefresh } from '../src/run/runLogic';
import { TraceDetail } from '../src/run/RunTrace';
import { TraceTools, toolFailure } from '../src/run/RunTrace';

test('活动预览只给截断内容标记省略号，保留边界处完整字符', () => {
  const prefix = '中'.repeat(159);
  assert.equal(activityPreview(prefix + '文'), prefix + '文');
  assert.equal(activityPreview(prefix + '😀'), prefix + '…');
  assert.equal(activityPreview(prefix.slice(1) + '😀文'), prefix.slice(1) + '😀…');
});

test('过程详情遇到结束时间早于开始时间时不伪造耗时', () => {
  const markup = renderToStaticMarkup(createElement(TraceDetail, {
    row: {
      id: 'trace-1',
      time: '2026-12-24T00:00:00Z',
      nodeInvocationId: 'slot-a',
      type: 'business',
      detail: {
        startedAt: '2026-12-24T00:00:02Z',
        endedAt: '2026-12-24T00:00:01Z',
        text: '已收到',
      },
    },
  }));
  assert.doesNotMatch(markup, /耗时/);
});

test('工具拒绝或超时时显示可读状态和错误原因', () => {
  const denied = renderToStaticMarkup(createElement(TraceTools, {
    tools: [{ name: '写入文件', status: 'denied', result: { message: '需要用户确认' } }],
  }));
  assert.match(denied, /已拒绝/);
  assert.match(denied, /需要用户确认/);
  assert.equal(toolFailure({ result: { error: '连接超时' } }), '连接超时');
});

test('任务简介跨越代理对时以实际分段数为准', () => {
  const brief = '甲'.repeat(2047) + '😀' + '乙'.repeat(2047);
  const rows = processRows([], new Set(), brief);
  assert.deepEqual(rows.map(row => row.count), [3, 3, 3]);
  assert.equal(rows.map(row => row.segment.kind === 'brief' && row.segment.text).join(''), brief);
});

test('长回复优先按段落切开，连续文字不丢字符或拆开代理对', () => {
  const paragraph = '甲'.repeat(1200) + '\n\n';
  const text = paragraph + '乙'.repeat(2047) + '🎉'.repeat(50000);
  const chunks = splitReply(text);
  assert.equal(chunks[0], paragraph);
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.every((part) => part.length <= 2048 && !/[\uD800-\uDFFF]/u.test(part)));
});

test('长代码块在分块后保留语言、代码和结束后的正文', () => {
  const lines = 'const answer = 42;\n'.repeat(500);
  const chunks = splitReply('```ts\n' + lines + '```\n\n**结束**');
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((part) => part.startsWith('```ts\n')));
  assert.equal(chunks.map((part) => part.slice(6)).join(''), lines + '```\n\n**结束**');
});

test('群聊先挂载一段，展开后仅最后一段提示流式接收', () => {
  const speech = {
    kind: 'text' as const,
    discussionType: 'discussion.speech',
    id: 'a',
    text: '内容'.repeat(5000),
    streaming: true,
    rationale: '依据',
  };
  const preview = processRows([speech], new Set());
  const full = processRows([speech], new Set(['a']));
  assert.equal(preview.length, 1);
  assert.equal(preview[0].key, full[0].key);
  assert.equal(full.length, preview[0].count);
  assert.equal(new Set(full.map((row) => row.key)).size, full.length);
  assert.equal(full.filter((row) => row.segment.kind === 'text' && row.segment.rationale).length, 1);
  assert.deepEqual(
    full.filter((row) => row.segment.kind === 'text' && row.segment.streaming),
    full.slice(-1),
  );
});

test('折叠的思考仅生成摘要', () => {
  const html = renderToStaticMarkup(
    createElement(ToolActivityList, {
      tools: [],
      activities: [{ request: 'a', label: '思考', thought: '开始' + 'a'.repeat(10000) + '末尾' }],
    }),
  );
  assert.match(html, /开始/);
  assert.doesNotMatch(html, /末尾/);
});

test('离开节点时即使分页请求返回也不再加载下一页', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    loadTraceRefresh(
      async () => {
        calls++;
        controller.abort();
        return { entries: [{ id: 'a', time: '', type: 'business', nodeInvocationId: 'slot', detail: {} }], next: 1, more: true };
      },
      0,
      true,
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  assert.equal(calls, 1);
});
