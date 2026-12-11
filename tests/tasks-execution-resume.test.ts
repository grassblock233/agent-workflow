import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {act, createElement} from 'react';
import {createRoot} from 'react-dom/client';
import ExecutionResumeButton from '../src/client/features/tasks/ExecutionResumeButton.tsx';
import type {Run} from '../src/client/features/tasks/model.ts';

test('执行续跑仅在模型结果丢失时询问重发；取消不请求，确认使用原运行 ID', async t => {
    const dom = new JSDOM('<main></main>');
    const globals = {window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true};
    const saved = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, {value, configurable: true});
    const container = dom.window.document.querySelector('main')!;
    const root = createRoot(container);
    let consent = false, performed = 0;
    const confirm = t.mock.method(dom.window, 'confirm', (warning: string) => {
        assert.match(warning, /可能重复计费/);
        return consent;
    });
    const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        assert.equal(url, '/api/runs/original/resume');
        assert.equal(init.method, 'POST');
        assert.equal(init.body, '{}');
        return new Response(null, {status: 204});
    });
    const perform = async (operation: () => Promise<unknown>) => { performed++; await operation(); return true; };
    const run: Run = {runId: 'original', workspaceId: 'ws', kind: 'execution', status: 'interrupted', phase: 'executing', round: 3, graphVersion: 'g', revision: 1};
    const render = async (overrides: Partial<Run>, busy = false) => act(async () => root.render(createElement(ExecutionResumeButton, {run: {...run, ...overrides}, busy, perform})));
    const click = async () => act(async () => container.querySelector('button')!.click());
    try {
        await render({});
        assert.equal(container.querySelector('button'), null);
        await render({canResume: true, resumeRequiresConfirmation: true}, true);
        assert.equal(container.querySelector('button')?.disabled, true);
        await click();
        assert.equal(confirm.mock.callCount(), 0);
        await render({canResume: true, resumeRequiresConfirmation: true});
        await click();
        assert.equal(confirm.mock.callCount(), 1);
        assert.equal(fetch.mock.callCount(), 0);
        assert.equal(performed, 0);
        consent = true;
        await click();
        assert.equal(confirm.mock.callCount(), 2);
        assert.equal(fetch.mock.callCount(), 1);
        assert.equal(performed, 1);
        await render({status: 'failed', canResume: true});
        await click();
        assert.equal(confirm.mock.callCount(), 2);
        assert.equal(fetch.mock.callCount(), 2);
    } finally {
        await act(async () => root.unmount());
        dom.window.close();
        for (const [key, descriptor] of Object.entries(saved)) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
});
