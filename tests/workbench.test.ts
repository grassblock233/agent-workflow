import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import Discussion from '../src/client/features/workbench/Discussion.tsx';
import AnswerCard from '../src/client/features/workbench/AnswerCard.tsx';
import {collectReview, decodeMarkdown, visibleLinks, delivered, repairRounds, validateConnection, type Run, type RunGraph, type Question} from '../src/client/features/workbench/model.ts';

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

test('draft edges cannot form dependency cycles or bypass fixed gates', () => {
    assert.match(validateConnection(graph, 'A', 'B'), /已存在/);
    assert.match(validateConnection(graph, 'B', 'A'), /成环/);
    assert.match(validateConnection(graph, 'A', 'deliver'), /审查/);
    assert.equal(validateConnection(graph, 'B', 'merge'), '');
});

test('review retained into repair is not shown as the new round review', () => {
    const review = {verdict: 'failed', reviewedCommit: 'a', issues: ['条件未通过']};
    const next = {...run, phase: 'repairing', round: 2, review};
    const reviews = collectReview(next, graph, {});
    assert.deepEqual(reviews, {1: review});
    assert.deepEqual(repairRounds(next, graph, reviews), []);
    const planning = {...graph, instances: [{agentId: 'planner', id: 'run/exec/2/plan', role: '编排', task: '修复'}]};
    assert.deepEqual(repairRounds(next, planning, reviews), [{from: 1, to: 2, review}]);
    assert.equal(collectReview({...next, phase: 'merged_pending_review'}, planning, reviews), reviews);
    const inspected = {...planning, instances: [...planning.instances, {agentId: 'review', id: 'run/exec/2/inspection', role: '审查', task: '验证'}]};
    const passed = {verdict: 'passed', reviewedCommit: 'b'};
    assert.deepEqual(collectReview({...next, phase: 'merged_pending_review', review: passed}, inspected, reviews), {1: review, 2: passed});
});

test('a restored answer card opens the saved question without submitting it',()=>{
    const q:Question={kind:'business',id:'q',runId:'r',question:'澄清',items:[{question:'A?',options:['A1','A2']},{question:'B?',options:['B1','B2']}],draft:{index:1,answers:[{option:0},{custom:'特别说明'}]}};
    const html=renderToStaticMarkup(createElement(AnswerCard,{q,busy:false,submit:()=>{}}));
    assert.match(html,/B\?/); assert.doesNotMatch(html,/A1|跳过/);assert.match(html,/特别说明/);assert.match(html,/提交全部答复/);
});

test('the discussion room interleaves attributed messages above reply controls', () => {
    const question: Question = {id: 'ask', runId: run.runId, kind: 'business', agentId: 'host', question: '需要支持离线吗？'};
    const analysisRun: Run = {...run, kind: 'analysis', phase: 'discussing', status: 'waiting', conversation: {
        request: '做一个排班工具',
        questions: [{id: 'old', question: '需要导出吗？', answer: '需要 CSV'}, question],
        discussion: [{id: 'speaker-1', kind: 'speech', pass: 1, stage: 'design', speakerId: 'design', text: '建议按周轮换'}],
    }};
    const noop = () => {};
    const html = renderToStaticMarkup(createElement(Discussion, {
        snap: {run: analysisRun, graph: {...graph, agents: [{id: 'design', role: '设计顾问', task: '', prompt: ''}]}, questions: [question]},
        workspace: true, busy: false, auto: false, text: '', setAuto: noop, setText: noop, onStart: noop, onAnswer: noop, onDecision: noop,
    }));
    assert.match(html,/对话记录.*设计顾问.*建议按周轮换.*需要 CSV.*需要支持离线吗/s);
    assert.equal(html.match(/发送答复/g)?.length,1);
    assert.match(html,/终止/);
});

test('visible workflow hides input and compiler, but keeps review feedback separate from dependencies', () => {
    const links = visibleLinks(graph, graph.nodes.filter(n => n.kind === 'executor'));
    assert.deepEqual(links, [{from: 'A', to: 'B'}, {from: 'review', to: 'A', outcome: 'changes_requested'}]);
    assert.ok(!links.some(e => e.from === 'planner' || e.to === 'planner'));
});

test('imports UTF-8 and BOM-marked UTF-16 Markdown and rejects invalid bytes', () => {
    const markdown = '# 正式规格\r\n内容';
    assert.equal(decodeMarkdown(new TextEncoder().encode('\uFEFF' + markdown).buffer), markdown);
    assert.equal(decodeMarkdown(Uint8Array.from(Buffer.from('\uFEFF' + markdown, 'utf16le')).buffer), markdown);
    assert.throws(() => decodeMarkdown(Uint8Array.of(0xff, 0xff).buffer));
    assert.throws(() => decodeMarkdown(new TextEncoder().encode('   ').buffer), /为空/);
});
