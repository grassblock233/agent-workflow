import assert from 'node:assert/strict';
import test from 'node:test';
import {act, createElement} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {renderToStaticMarkup} from 'react-dom/server';
import NodeReport, {ReportEntries} from '../src/client/features/tasks/NodeReport.tsx';
import {api} from '../src/client/features/tasks/model.ts';
import {readReportPages, selectNodeEvents, type LogEntry} from '../src/client/features/tasks/reportData.ts';

const event = (id: number, agentId = 'executor', round = 1): LogEntry => ({id, agentId, round,
    time: '2026-12-08T01:00:00Z', kind: 'tool', state: 'failed', title: '写入失败', phase: 'executing', detail: '文件只读'});

test('报告按需读取，刷新失败保留旧结果，切换节点取消旧请求且不显示过期结果', async () => {
    const dom = new JSDOM('<div id="root"></div>');
    dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    const keys = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'] as const;
    const descriptors = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
    keys.forEach((key, i) => Object.defineProperty(globalThis, key, {configurable: true, writable: true, value: [dom.window, dom.window.document, true][i]}));
    const root = createRoot(dom.window.document.getElementById('root')!);
    const original = api.logs;
    let calls = 0;
    try {
        api.logs = async () => { calls++; return {entries: [event(1)], more: false, status: 'failed'}; };
        const render = (agentId: string) => root.render(createElement(NodeReport, {key: agentId, runId: 'run', agentId, round: 1}));
        const click = () => dom.window.document.querySelector<HTMLButtonElement>('dialog[open] button, .exec-report:not(:has(dialog[open])) > button')!.click();
        await act(async () => render('executor'));
        assert.equal(calls, 0);
        await act(async () => click());
        assert.match(dom.window.document.body.textContent!, /文件只读/);
        api.logs = async () => { throw new Error('连接失败'); };
        await act(async () => click());
        assert.match(dom.window.document.body.textContent!, /连接失败.*上次读取结果.*文件只读/s);
        let signal: AbortSignal | undefined;
        let finish!: (value: Awaited<ReturnType<typeof api.logs>>) => void;
        api.logs = async (_id, _after, currentSignal) => { signal = currentSignal; return new Promise(resolve => { finish = resolve; }); };
        await act(async () => click());
        await act(async () => render('review'));
        assert.equal(signal?.aborted, true);
        await act(async () => finish({entries: [event(2)], more: false, status: 'failed'}));
        assert.doesNotMatch(dom.window.document.body.textContent!, /文件只读|连接失败/);
    } finally {
        await act(async () => root.unmount());
        api.logs = original;
        keys.forEach((key, i) => { const descriptor = descriptors[i]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
        dom.window.close();
    }
});

test('节点报告隔离节点和返工轮次，全流程保留无节点的阶段记录', () => {
    const entries = [event(1), event(2, 'review'), event(3, 'executor', 2), {...event(4), agentId: undefined, kind: 'phase' as const}];
    assert.deepEqual(selectNodeEvents(entries, 'executor', 1).map(e => e.id), [1]);
    assert.deepEqual(selectNodeEvents(entries, 'executor', 2).map(e => e.id), [3]);
    assert.deepEqual(selectNodeEvents(entries, undefined, 1).map(e => e.id), [1, 2, 4]);
    assert.deepEqual(selectNodeEvents(entries, 'unknown', 1), []);
});

test('报告读取超过一页的完整事件，不漏掉末页错误', async () => {
    const calls: number[] = [];
    const entries = await readReportPages(async after => {
        calls.push(after);
        return {entries: after === 0 ? Array.from({length: 100}, (_, i) => event(i + 1)) : [event(105)], more: after === 0, status: 'failed'};
    });
    assert.deepEqual(calls, [0, 100]);
    assert.equal(entries.length, 101);
    assert.equal(entries.at(-1)?.id, 105);
});

test('报告分页失败或游标不推进时中止，不把部分记录当完整结果', async () => {
    await assert.rejects(readReportPages(async after => {
        if (after) throw new Error('网络断开');
        return {entries: [event(1)], more: true, status: 'running'};
    }), /网络断开/);
    await assert.rejects(readReportPages(async () => ({entries: [], more: true, status: 'running'})), /分页为空/);
    await assert.rejects(readReportPages(async () => ({entries: [event(1)], more: true, status: 'running'})), /游标异常/);
});

test('报告显示节点错误、模糊需求提问、拒绝授权及命令退出码，并转义文本', () => {
    const html = renderToStaticMarkup(createElement(ReportEntries, {entries: [event(1),
        {...event(2, 'planner'), kind: 'question', state: 'waiting', title: '导出格式不明确', detail: '请选择 PDF 或 CSV'},
        {...event(3), kind: 'approval', state: 'denied', title: '命令被拒绝', reason: '需要用户授权', command: '<script>alert(1)</script>', exitCode: 1}]}));
    for (const text of ['文件只读', '请选择 PDF 或 CSV', '等待回答或授权', '已拒绝', '退出码：1', '节点：planner']) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
});
