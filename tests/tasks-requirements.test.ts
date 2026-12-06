import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import RequirementsStage from '../src/client/features/tasks/RequirementsStage.tsx';
import type {Snapshot} from '../src/client/features/tasks/model.ts';

const base = {
    graphVersion: 'graph_1', revision: 1, workspaceId: 'ws', kind: 'analysis' as const,
    round: 2, status: 'completed' as const,
};

const discussion = [
    {id: 'agenda', kind: 'agenda' as const, speakerId: 'host', pass: 1, stage: 'design' as const, topics: ['标签条的位置']},
    {id: 'call', kind: 'selection' as const, speakerId: 'host', pass: 1, stage: 'design' as const, speakerIds: ['design']},
    {id: 'speech', kind: 'speech' as const, speakerId: 'design', pass: 1, stage: 'design' as const, text: '建议放在标题下方，一行横向滑动。'},
];

const agents = [{id: 'design', role: '交互设计', task: '', prompt: ''}];

function markup(snapshot: Snapshot) {
    return renderToStaticMarkup(createElement(RequirementsStage, {
        snapshot, loading: false, error: '', busy: false,
        onAnswer: () => {}, onDecision: () => {}, onCancel: () => {}, onResume: () => {},
        onRetry: () => {}, onCopy: () => {}, onHandoff: () => {}, onOpenExecution: () => {}, onEdit: () => {}, onStart: () => {},
    }));
}

test('讨论按主持人点名与角色发言渲染，并显示已发布的设计规格', () => {
    const snapshot: Snapshot = {
        run: {
            ...base, runId: 'run_1', phase: 'published', specRef: {specId: 'spec_1', version: 1},
            conversation: {request: '给相册页加标签筛选', questions: [], discussion},
        },
        graph: {...base, maxRoundsPerTopic: 3, agents, instances: [], nodes: [], edges: []},
        questions: [],
    };
    const html = markup(snapshot);
    assert.match(html, /需求与讨论/);
    assert.match(html, /主持人/);
    assert.match(html, /交互设计/);
    assert.match(html, /建议放在标题下方/);
    assert.match(html, /请 交互设计 发言/);
    assert.match(html, /设计规格 V1/);
    assert.match(html, /确认并进入执行/);
    assert.match(html, /编辑执行图/);
    assert.match(html, /\.weave\/specs\/spec_1\/1\.md/);
});

test('未收敛时把问题渲染成决定卡，而不是普通问答', () => {
    const snapshot: Snapshot = {
        run: {
            ...base, runId: 'run_2', phase: 'discussing', status: 'waiting',
            conversation: {request: '给相册页加标签筛选', questions: [], discussion},
        },
        graph: {...base, maxRoundsPerTopic: 3, agents, instances: [], nodes: [], edges: []},
        questions: [{
            id: 'q1', runId: 'run_2', kind: 'business', question: '标签数据放在哪里？',
            items: [{question: '读取方式', options: ['读取 tags.json', '写在页面配置']}],
        }],
    };
    const html = markup(snapshot);
    assert.match(html, /需要你决定/);
    assert.match(html, /标签数据放在哪里/);
    assert.match(html, /读取 tags\.json/);
    assert.match(html, /提交决定/);
    assert.doesNotMatch(html, /设计规格 V1/);
});

test('工具授权请求显示命令与批准入口', () => {
    const snapshot: Snapshot = {
        run: {
            ...base, runId: 'run_3', phase: 'executing', status: 'waiting',
            conversation: {request: '整理照片', questions: [], discussion: []},
        },
        graph: {...base, maxRoundsPerTopic: 3, agents: [], instances: [], nodes: [], edges: []},
        questions: [{id: 'q2', runId: 'run_3', kind: 'tool_approval', question: '允许读取照片目录？', command: 'ls ~/Photos', reason: '生成标签清单'}],
    };
    const html = markup(snapshot);
    assert.match(html, /需要你批准/);
    assert.match(html, /ls ~\/Photos/);
    assert.match(html, /批准本次/);
    assert.match(html, /拒绝本次/);
});
