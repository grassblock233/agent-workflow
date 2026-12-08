import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {act, createElement} from 'react';
import {createRoot} from 'react-dom/client';
import ExecutionTaskResult from '../src/client/features/tasks/ExecutionTaskResult.tsx';
import type {Run, RunGraph} from '../src/client/features/tasks/model.ts';
import {useRun} from '../src/client/features/tasks/useRun.ts';

const run: Run = {runId: 'run', workspaceId: 'ws', kind: 'execution', status: 'running', phase: 'executing', round: 2, graphVersion: 'g', revision: 1};
const taskId = 'task';
const commit = '0123456789abcdef'.repeat(2) + '01234567';
const latest = {commit, summary: '本轮摘要\n保留换行', checks: ['第一项条件', '第二项条件']};
const earlier = {commit: 'a'.repeat(40), summary: '历史摘要', checks: ['仅历史条件']};

test('同版本轮询更新节点执行结果；切换轮次不借用其他轮次的结果', async t => {
    const dom = new JSDOM('<main></main>');
    const globals = {window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true};
    const saved = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, {value, configurable: true});
    const container = dom.window.document.querySelector('main')!;
    const root = createRoot(container);
    let nextPoll: (() => void) | undefined;
    t.mock.method(dom.window, 'setTimeout', (callback: () => void, delay: number) => {
        assert.equal(delay, 1200);
        nextPoll = callback;
        return 1;
    });
    const graph: RunGraph = {graphVersion: 'g', revision: run.revision, nodes: [{id: taskId, kind: 'executor', state: 'done'}],
        edges: [], agents: [], instances: [{id: 'run/exec/2/task', agentId: taskId, role: '执行者', task: '任务说明'}],
        maxRoundsPerTopic: 1, taskResults: {1: {[taskId]: earlier}}};
    t.mock.method(globalThis, 'fetch', (url: string) => Promise.resolve(Response.json(
        url.endsWith('/graph') ? graph : url.endsWith('/questions') ? [] : run)));
    function Panel({round}: {round: number}) {
        const {snapshot} = useRun(run.runId);
        return snapshot ? createElement(ExecutionTaskResult, {results: snapshot.graph.taskResults, round, taskId}) : null;
    }
    try {
        await act(async () => root.render(createElement(Panel, {round: 2})));
        assert.match(container.textContent!, /暂无已确认的执行结果/);
        assert.doesNotMatch(container.textContent!, /历史摘要/);
        graph.taskResults![2] = {[taskId]: latest};
        assert.ok(nextPoll);
        await act(async () => nextPoll!());
        assert.deepEqual([...container.querySelectorAll('dt')].map(node => node.textContent), ['Git 提交', '执行摘要', '任务验收条件']);
        assert.equal(container.querySelector('code')?.textContent, commit);
        assert.equal(container.querySelector('.exec-task-summary')?.textContent, latest.summary);
        assert.deepEqual([...container.querySelectorAll('li')].map(node => node.textContent), latest.checks);
        assert.doesNotMatch(container.textContent!, /已通过/);
        await act(async () => root.render(createElement(Panel, {round: 1})));
        assert.equal(container.querySelector('code')?.textContent, earlier.commit);
        assert.doesNotMatch(container.textContent!, /本轮摘要|第一项条件/);
        await act(async () => root.render(createElement(Panel, {round: 3})));
        assert.match(container.textContent!, /暂无已确认的执行结果/);
        assert.doesNotMatch(container.textContent!, /历史摘要/);
    } finally {
        await act(async () => root.unmount());
        dom.window.close();
        for (const [key, descriptor] of Object.entries(saved)) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
});
