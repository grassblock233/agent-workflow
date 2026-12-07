import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import ExecutionQuestions from '../src/client/features/tasks/ExecutionQuestions.tsx';
import type {Question, Snapshot} from '../src/client/features/tasks/model.ts';

const runId = 'run';
const question: Question = {runId, id: `${runId}/planner/free`, kind: 'business', question: '导出什么格式？'};
const snapshot: Snapshot = {
    run: {runId, workspaceId: 'ws', kind: 'execution', status: 'waiting', phase: 'planning', round: 1, graphVersion: 'g', revision: 1},
    graph: {graphVersion: 'g', revision: 1, nodes: [], edges: [], agents: [], instances: [], maxRoundsPerTopic: 1},
    questions: [question, {
        ...question, id: `${runId}/planner/choice`, question: '确认交付范围',
        items: [{question: '交付形态', options: ['静态演示', '可实际操作']}, {question: '使用场景', options: ['本地', '网页']}],
        draft: {index: 1, answers: [{option: 0}, {option: 1}]},
    }, {
        ...question, id: `${runId}/git-baseline/empty-commit`, question: '确认首次提交',
    }, {
        ...question, id: `${runId}/approval`, kind: 'tool_approval', question: '工具操作授权',
    }, {...question, runId: 'other', question: '其他运行的问题'}],
};

const markup = (current: Snapshot) => renderToStaticMarkup(createElement(ExecutionQuestions, {
    snapshot: current, busy: false, perform: async () => true,
}));

test('执行编排未生成画布时也显示业务问题，恢复选择题草稿，不重复显示基线确认或工具审批', () => {
    const html = markup(snapshot);
    assert.match(html, /2 项执行提问待回答/);
    assert.match(html, /导出什么格式？/);
    assert.match(html, /确认交付范围/);
    assert.match(html, /第 2 \/ 2 题/);
    assert.match(html, /aria-pressed="true">网页/);
    assert.doesNotMatch(html, /确认首次提交|工具操作授权|其他运行的问题/);
    assert.equal(markup({...snapshot, run: {...snapshot.run, status: 'cancelled'}}), '');
});
