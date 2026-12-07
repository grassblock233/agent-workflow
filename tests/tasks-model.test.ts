import assert from 'node:assert/strict';
import test from 'node:test';
import {collectReview, decodeMarkdown, visibleLinks, delivered, removeExecutor, validateConnection, type Run, type RunGraph} from '../src/client/features/tasks/model.ts';
import {addExecutor, copyRuntimeGraph} from '../src/client/features/tasks/workflowDraft.ts';

const run: Run = {runId: 'run', workspaceId: 'ws', kind: 'execution', phase: 'merged_pending_review', status: 'running', round: 1, revision: 1, graphVersion: 'execution-default-1'};
const graph: RunGraph = {
    revision: 1, graphVersion: run.graphVersion, maxRoundsPerTopic: 3, agents: [], instances: [],
    nodes: [{id: 'planner', kind: 'planner'}, {id: 'A', kind: 'executor'}, {id: 'B', kind: 'executor'}, {id: 'merge', kind: 'merge'}, {id: 'review', kind: 'review'}, {id: 'deliver', kind: 'deliver'}],
    edges: [{from: 'review', to: 'planner', outcome: 'changes_requested'}, {from: 'A', to: 'B'}],
};

test('only completed and delivered is a delivery', () => {
    assert.equal(delivered({...run, status: 'completed'}), false);
    assert.equal(delivered({...run, phase: 'delivered'}), false);
    assert.equal(delivered({...run, phase: 'delivered', status: 'completed'}), true);
});

test('a reusable graph excludes later repair tasks and runtime state', () => {
    const graphWithRepair: RunGraph = {...graph, rounds: {1: ['A', 'B'], 2: ['repair']},
        nodes: [...graph.nodes.map(node => ({...node, state: 'done'})), {id: 'repair', kind: 'executor'}],
        edges: [...graph.edges, {from: 'repair', to: 'merge'}], positions: {A: {x: 1, y: 2}, repair: {x: 3, y: 4}}};
    const original = structuredClone(graphWithRepair);
    const draft = copyRuntimeGraph({run, graph: graphWithRepair, questions: []}, {specId: 'spec', version: 1});
    assert.deepEqual(draft.diagram.nodes.map(node => node.id), graph.nodes.map(node => node.id));
    assert.ok(draft.diagram.nodes.every(node => !node.state));
    assert.deepEqual(draft.diagram.edges, graph.edges);
    assert.deepEqual(draft.positions, {A: {x: 1, y: 2}});
    assert.deepEqual(graphWithRepair, original);
});

test('draft edges cannot form dependency cycles or bypass fixed gates', () => {
    assert.match(validateConnection(graph, 'A', 'B'), /已存在/);
    assert.match(validateConnection(graph, 'B', 'A'), /成环/);
    assert.match(validateConnection(graph, 'A', 'deliver'), /审查/);
    assert.equal(validateConnection(graph, 'B', 'merge'), '');
    assert.equal(validateConnection(graph, 'merge', 'review'), '');
    assert.match(validateConnection(graph, 'review', 'planner'), /已存在/);
});

test('manual addition leaves the new executor disconnected', () => {
    const draft = addExecutor(graph, 'new');
    assert.equal(draft.nodes.at(-1)?.id, 'new');
    assert.equal(draft.agents.at(-1)?.id, 'new');
    assert.deepEqual(draft.edges, graph.edges);
    assert.equal(validateConnection(draft, 'new', 'B'), '');
});

test('deleting an executor reconnects its dependencies and preserves the last executor', () => {
    const draft = {...graph, nodes: graph.nodes.map(node => node.id === 'A' ? {...node, agentId: 'A'} : node),
        agents: [{id: 'A', role: 'A', task: '任务 A', prompt: '完成任务 A'}],
        edges: [...graph.edges, {from: 'planner', to: 'A'}, {from: 'B', to: 'merge'}]};
    const remaining = removeExecutor(draft, 'A');
    assert.deepEqual(remaining.edges, [
        {from: 'review', to: 'planner', outcome: 'changes_requested'},
        {from: 'B', to: 'merge'}, {from: 'planner', to: 'B'},
    ]);
    assert.ok(!remaining.nodes.some(node => node.id === 'A'));
    assert.deepEqual(remaining.agents, []);
    assert.equal(removeExecutor(remaining, 'B'), remaining);
    assert.equal(removeExecutor(remaining, 'review'), remaining);
});

test('review retained into repair is not shown as the new round review', () => {
    const review = {verdict: 'failed', reviewedCommit: 'a', issues: ['条件未通过']};
    const next = {...run, phase: 'repairing', round: 2, review};
    const reviews = collectReview(next, graph, {});
    assert.deepEqual(reviews, {1: review});
    const planning = {...graph, instances: [{agentId: 'planner', id: 'run/exec/2/plan', role: '编排', task: '修复'}]};
    assert.equal(collectReview({...next, phase: 'merged_pending_review'}, planning, reviews), reviews);
    const inspected = {...planning, instances: [...planning.instances, {agentId: 'review', id: 'run/exec/2/inspection', role: '审查', task: '验证'}]};
    const passed = {verdict: 'passed', reviewedCommit: 'b'};
    assert.deepEqual(collectReview({...next, phase: 'merged_pending_review', review: passed}, inspected, reviews), {1: review, 2: passed});
});

test('execution canvas shows the review return path to root implementation tasks', () => {
    const tasks = graph.nodes.filter(n => n.kind === 'executor');
    assert.deepEqual(visibleLinks(graph, tasks, true), [
        {from: 'A', to: 'B'},
        {from: 'review', to: 'A', outcome: 'changes_requested'},
    ]);
    const repairGraph: RunGraph = {...graph,
        nodes: [...graph.nodes, {id: 'r2_fix', kind: 'executor'}],
        edges: [...graph.edges, {from: 'planner', to: 'merge', outcome: 'all_tasks_finished'},
            {from: 'planner', to: 'r2_fix'}, {from: 'r2_fix', to: 'merge'}]};
    const links = visibleLinks(repairGraph, [repairGraph.nodes.at(-1)!], true);
    assert.deepEqual(links, [
        {from: 'r2_fix', to: 'merge'},
        {from: 'review', to: 'r2_fix', outcome: 'changes_requested'},
    ]);
});

test('imports UTF-8 and BOM-marked UTF-16 Markdown and rejects invalid bytes', () => {
    const markdown = '# 正式规格\r\n内容';
    assert.equal(decodeMarkdown(new TextEncoder().encode('\uFEFF' + markdown).buffer), markdown);
    assert.equal(decodeMarkdown(Uint8Array.from(Buffer.from('\uFEFF' + markdown, 'utf16le')).buffer), markdown);
    assert.throws(() => decodeMarkdown(Uint8Array.of(0xff, 0xff).buffer));
    assert.throws(() => decodeMarkdown(new TextEncoder().encode('   ').buffer), /为空/);
});
