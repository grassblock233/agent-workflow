import assert from 'node:assert/strict';
import {register} from 'node:module';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {act, createElement} from 'react';
import type {Question, Run, RunGraph, Workspace} from '../src/client/features/workbench/model.ts';

// Node does not need Vite's CSS side-effect imports to exercise React reconciliation.
register(`data:text/javascript,${encodeURIComponent(`
export function load(url, context, next) {
    if (url.endsWith('.css')) return {format: 'module', source: '', shortCircuit: true};
    return next(url, context);
}`)}`);

test('new analysis sessions replace the chat in place without stopping the previous run', async t => {
    const {window} = new JSDOM('<div id="root"></div>', {url: 'http://localhost'});
    const globals = {
        window, document: window.document, sessionStorage: window.sessionStorage,
        ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
    };
    const descriptors = Object.getOwnPropertyDescriptors(globalThis);
    for (const [name, value] of Object.entries(globals)) {
        Object.defineProperty(globalThis, name, {configurable: true, writable: true, value});
    }
    t.after(() => {
        for (const name of Object.keys(globals)) {
            if (descriptors[name]) Object.defineProperty(globalThis, name, descriptors[name]);
            else Reflect.deleteProperty(globalThis, name);
        }
        window.close();
    });

    const workspace: Workspace = {workspaceId: 'ws', path: '/workspace', gitReady: false};
    function analysisRun(runId: string, status: Run['status'], request: string): Run {
        return {runId, status, kind: 'analysis', workspaceId: workspace.workspaceId, phase: 'discussing',
            round: 1, revision: 1, graphVersion: 'analysis-1', conversation: {request, questions: [], discussion: []}};
    }
    const runs = new Map([
        ['cancelled', analysisRun('cancelled', 'cancelled', '已取消会话的消息')],
        ['waiting', analysisRun('waiting', 'waiting', '待答会话的消息')],
        ['running', analysisRun('running', 'running', '运行中会话的消息')],
    ]);
    const question: Question = {id: 'q', runId: 'waiting', kind: 'business', question: '还需确认什么？', items: [
        {question: '是否需要导出？', options: ['需要', '不需要']},
    ]};
    const graph: RunGraph = {revision: 1, graphVersion: 'analysis-1', maxRoundsPerTopic: 3, agents: [], nodes: [], edges: [], instances: []};
    const posts: {url: string; body: unknown}[] = [];
    const signals = new Map<string, AbortSignal>();
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        if (init.method === 'POST') {
            const body = JSON.parse(String(init.body));
            posts.push({url, body});
            assert.equal(url, '/api/runs');
            runs.set('new', analysisRun('new', 'running', body.input.text));
            return Response.json({runId: 'new'});
        }
        if (url === '/api/workspaces/ws') return Response.json(workspace);
        if (url === '/api/analysis-sessions') return Response.json([{...workspace,
            runs: Array.from(runs, ([id, run]) => ({id, text: run.conversation!.request}))}]);
        const [, id, resource] = url.match(/^\/api\/runs\/([^/]+)(?:\/(graph|questions))?$/) ?? [];
        assert.ok(runs.has(id), `Unexpected request: ${url}`);
        if (init.signal) signals.set(id, init.signal);
        return Response.json(resource === 'graph' ? graph : resource === 'questions' ? id === 'waiting' ? [question] : [] : runs.get(id));
    });
    const errors = t.mock.method(console, 'error', () => {});
    window.sessionStorage.setItem('weave-workbench-v1', JSON.stringify({workspace, ids: {analysis: 'cancelled'}, versions: []}));

    const {default: Workbench} = await import('../src/client/features/workbench/Workbench.tsx');
    const {createRoot} = await import('react-dom/client');
    const container = document.getElementById('root')!;
    const root = createRoot(container);
    const main = () => container.querySelector('main')!;
    const click = (label: string) => act(async () => {
        const button = Array.from(container.querySelectorAll('button')).find(el => el.textContent?.trim() === label);
        assert.ok(button, `Missing button: ${label}`);
        button.click();
    });
    function oneChat() {
        assert.equal(main().querySelectorAll('.analysis-chat').length, 1);
        assert.equal(main().querySelectorAll('.wb-composer').length, 1);
        assert.equal(main().querySelectorAll('.chat-progress').length, 1);
    }
    function emptyChat() {
        oneChat();
        assert.equal(main().querySelector<HTMLTextAreaElement>('#requirements')?.value, '');
        assert.equal(main().querySelector<HTMLInputElement>('input[type=checkbox]')?.checked, false);
        assert.equal(main().querySelector('.chat-progress[open]'), null);
        assert.equal(container.querySelector('.chat-history button[aria-current]'), null);
        assert.doesNotMatch(main().textContent!, /会话的消息|从检查点续跑|是否需要导出/);
        assert.match(container.querySelector('.wb-workspace-summary')!.textContent!, /\/workspace/);
        assert.deepEqual(posts, []);
    }
    try {
        await act(async () => root.render(createElement(Workbench)));
        oneChat();
        assert.match(main().textContent!, /已取消会话的消息.*从检查点续跑/s);
        assert.doesNotMatch(main().textContent!, /新建运行/);
        main().querySelector<HTMLDetailsElement>('.chat-progress')!.open = true;
        await click('＋ 新会话');
        emptyChat();
        main().querySelector<HTMLDetailsElement>('.chat-progress')!.open = true;
        await click('＋ 新会话');
        emptyChat();

        for (const [id, text] of [['waiting', '待答会话的消息'], ['running', '运行中会话的消息'], ['cancelled', '已取消会话的消息']]) {
            await click(text);
            oneChat();
            assert.ok(main().textContent!.includes(text));
            if (id === 'waiting') assert.match(main().textContent!, /是否需要导出/);
            const signal = signals.get(id);
            assert.equal(signal?.aborted, false);
            await click('＋ 新会话');
            emptyChat();
            assert.equal(signal?.aborted, true);
        }

        const input = main().querySelector<HTMLTextAreaElement>('#requirements')!;
        async function type(text: string) {
            await act(async () => {
                Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
                input.dispatchEvent(new window.Event('input', {bubbles: true}));
            });
        }
        await type('未提交的输入');
        await act(async () => main().querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
        await click('＋ 新会话');
        emptyChat();
        await type('全新的需求');
        await click('启动需求分析 ↗');
        oneChat();
        assert.match(main().textContent!, /全新的需求/);
        assert.doesNotMatch(main().textContent!, /会话的消息/);
        assert.deepEqual(posts, [{url: '/api/runs', body: {workspaceId: 'ws', kind: 'analysis', input: {text: '全新的需求', autoExecute: false}}}]);
        assert.deepEqual(errors.mock.calls.map(call => call.arguments), []);
    } finally {
        await act(async () => root.unmount());
    }
});
