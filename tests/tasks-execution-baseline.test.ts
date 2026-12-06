import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {act, createElement} from 'react';
import {createRoot} from 'react-dom/client';
import ExecutionBaselinePrompt from '../src/client/features/tasks/ExecutionBaselinePrompt.tsx';
import type {Question, Snapshot} from '../src/client/features/tasks/model.ts';

const runId = 'analysis-exec';
const question: Question = {
    runId, id: `${runId}/git-baseline/empty-commit`, kind: 'business', question: '允许创建首次空提交吗？',
};
const snapshot: Snapshot = {
    run: {runId, workspaceId: 'ws', kind: 'execution', status: 'waiting', phase: 'planning', round: 1, graphVersion: 'g', revision: 1},
    graph: {graphVersion: 'g', revision: 1, nodes: [], edges: [], agents: [], instances: [], maxRoundsPerTopic: 1},
    questions: [question],
};

test('首次空提交只对当前执行的问题弹出，暂缓不作答，错误后可重试', async t => {
    const dom = new JSDOM('<h1 tabindex="-1">执行任务</h1><main></main>');
    const {window} = dom;
    const {document, HTMLElement, HTMLDialogElement} = window;
    // JSDOM does not implement the native modal methods. The real keyboard/focus behavior is verified in the browser.
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    const globals = {window, document, HTMLElement, IS_REACT_ACT_ENVIRONMENT: true};
    const saved = Object.fromEntries(Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)]));
    Object.assign(globalThis, globals);
    const root = createRoot(document.querySelector('main')!);
    const heading = document.querySelector('h1')!;
    const fallbackFocus = {current: heading};
    let refreshed = 0;
    let answered = 0;
    const posts: {url: string; body: unknown}[] = [];
    let respond: (response: Response) => void;
    t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
        posts.push({url, body: JSON.parse(String(init.body))});
        return new Promise<Response>(resolve => { respond = resolve; });
    });
    const render = (current: Snapshot, suspended = false) => act(() => root.render(createElement(ExecutionBaselinePrompt, {
        snapshot: current, suspended, fallbackFocus, refresh: () => { refreshed++; }, onAnswered: () => { answered++; },
    })));
    const modal = () => document.querySelector('dialog[open]');
    const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!;
    const click = (text: string) => act(() => button(text).click());
    const answerUrl = `/api/runs/${runId}/questions/${encodeURIComponent(question.id)}/answer`;

    try {
        await render({...snapshot, questions: [
            {...question, id: `${runId}/other`},
            {...question, kind: 'tool_approval'}, {...question, runId: 'another-run'},
        ]});
        assert.equal(modal(), null);
        await render(snapshot, true);
        assert.equal(modal(), null);
        await render(snapshot);
        assert.equal(document.activeElement, modal()?.querySelector('h2'));

        await act(() => { modal()!.dispatchEvent(new window.Event('cancel', {cancelable: true})); });
        assert.equal(modal(), null);
        assert.equal(posts.length, 0);
        assert.equal(document.activeElement, button('待确认：首次空提交'));
        await render({...snapshot, run: {...snapshot.run, revision: 2}});
        assert.equal(modal(), null, '下一次轮询不重新弹开已暂缓的问题');
        await click('待确认：首次空提交');

        await act(() => { button('同意').click(); button('拒绝').click(); });
        assert.deepEqual(posts, [{url: answerUrl, body: {answer: '同意'}}]);
        assert.equal(button('稍后处理').disabled, true);
        await act(async () => respond(Response.json({error: '暂时无法提交'}, {status: 503})));
        assert.equal(modal()?.querySelector('[role="alert"]')?.textContent, '暂时无法提交');
        assert.equal(refreshed, 1);
        assert.equal(answered, 0);
        await click('同意');
        assert.deepEqual(posts[1], {url: answerUrl, body: {answer: '同意'}});
        await act(async () => respond(new Response(null, {status: 204})));
        assert.equal(modal(), null);
        assert.equal(document.activeElement, heading);
        await render(snapshot);
        assert.equal(modal(), null, '成功答复后不能被缓存的旧问题重新打开');
        assert.equal(refreshed, 2);
        assert.equal(answered, 1);

        await render({...snapshot, questions: []});
        await render(snapshot);
        assert.ok(modal(), '重新载入仍待答的问题会自动打开');
        await click('拒绝');
        assert.deepEqual(posts[2], {url: answerUrl, body: {answer: '拒绝'}});
        await act(async () => respond(Response.json({error: '问题已关闭'}, {status: 409})));
        assert.equal(refreshed, 3);
        await render({...snapshot, questions: []});
        assert.equal(modal(), null, '后端确认其他页面已回答后关闭');
        assert.equal(answered, 1);
    } finally {
        await act(() => root.unmount());
        dom.window.close();
        Object.assign(globalThis, saved);
    }
});
