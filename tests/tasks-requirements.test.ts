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
        onAnswer: () => {}, onSaveDraft: async () => true, onDecision: () => {}, onCancel: () => {}, onResume: () => {},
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

test('已答问答按提交顺序进入讨论，并随所在段落折叠', () => {
    const snapshot: Snapshot = {
        run: {
            ...base, runId: 'run_history', phase: 'discussing', status: 'running',
            conversation: {
                questions: [
                    {id: 'first', agentId: 'host', question: '需要离线吗？', order: 1, answerOrder: 2, answer: '需要离线'},
                    {id: 'ruling', agentId: 'host', question: '标签数据放在哪里？', order: 5, answerOrder: 7, answer: '使用 tags.json'},
                ],
                discussion: [
                    {...discussion[0], order: 3},
                    {...discussion[1], order: 4},
                    {...discussion[2], order: 6},
                    {id: 'summary', kind: 'ruling', speakerId: 'host', pass: 1, stage: 'design', text: '已记录决定', order: 8},
                    {id: 'next', kind: 'agenda', speakerId: 'host', pass: 2, stage: 'design', topics: ['下一段议题'], order: 9},
                ],
            },
        },
        graph: {...base, maxRoundsPerTopic: 3, agents, instances: [], nodes: [], edges: []},
        questions: [],
    };
    const html = markup(snapshot);
    assert.match(html, /<details[^>]*>.*需要离线吗？.*已答复.*需要离线.*标签条的位置.*标签数据放在哪里？.*建议放在标题下方.*使用 tags\.json.*已记录决定.*<\/details>.*下一段议题/s);
    assert.equal(html.match(/标签数据放在哪里？/g)?.length, 1);
    assert.equal(html.match(/使用 tags\.json/g)?.length, 1);
});

test('待答区逐题显示选项和自定义答复，并恢复已保存的题目', () => {
    const snapshot: Snapshot = {
        run: {
            ...base, runId: 'run_2', phase: 'discussing', status: 'waiting',
            conversation: {request: '给相册页加标签筛选', questions: [], discussion},
        },
        graph: {...base, maxRoundsPerTopic: 3, agents, instances: [], nodes: [], edges: []},
        questions: [{
            id: 'q1', runId: 'run_2', kind: 'business', question: '确认标签方案',
            items: [
                {question: '标签数据放在哪里？', options: ['读取 tags.json', '写在页面配置']},
                {question: '需要同步吗？', options: ['需要', '仅本地']},
            ],
        }, {
            id: 'q2', runId: 'run_2', kind: 'business', question: '标签如何排序？',
        }],
    };
    const html = markup(snapshot);
    assert.match(html, /需要你决定/);
    assert.match(html, /标签数据放在哪里/);
    assert.match(html, /读取 tags\.json/);
    assert.match(html, /下一题/);
    assert.match(html, /自定义回答/);
    assert.doesNotMatch(html, /需要同步吗|标签如何排序/);
    assert.doesNotMatch(html, /设计规格 V1/);
    snapshot.questions[0].draft = {index: 1, answers: [{option: 0}, {custom: '只同步标签名称'}]};
    const restored = markup(snapshot);
    assert.match(restored, /需要同步吗.*只同步标签名称.*上一题.*提交决定/s);
    assert.doesNotMatch(restored, /标签数据放在哪里|标签如何排序/);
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

test('需求运行失败和中断时显示原因及运行编号，并保留已有讨论', () => {
    for (const status of ['failed', 'interrupted'] as const) {
        const snapshot: Snapshot = {
            run: {...base, runId: 'run_failed', status, phase: 'clarifying', error: 'DeepSeek HTTP 401',
                conversation: {request: '测试需求', questions: [], discussion}},
            graph: {...base, maxRoundsPerTopic: 3, agents, instances: [], nodes: [], edges: []},
            questions: [],
        };
        const html = markup(snapshot);
        assert.match(html, /role="alert"/);
        assert.match(html, /DeepSeek HTTP 401/);
        assert.match(html, /run_failed/);
        assert.match(html, /建议放在标题下方/);
        assert.doesNotMatch(html, /讨论由主持人推进，需要你时才会打断/);
        assert.doesNotMatch(html, /继续讨论/);
        snapshot.run.canResume = true;
        assert.match(markup(snapshot), /继续讨论/);
    }
});

test('需求失败缺少错误详情时仍显示提示，恢复运行后隐藏旧错误', () => {
    const snapshot: Snapshot = {
        run: {...base, runId: 'run_no_error', status: 'failed', phase: 'clarifying'},
        graph: {...base, maxRoundsPerTopic: 3, agents, instances: [], nodes: [], edges: []},
        questions: [],
    };
    assert.match(markup(snapshot), /未提供详细原因/);
    snapshot.run.status = 'running';
    snapshot.run.error = '旧错误';
    assert.doesNotMatch(markup(snapshot), /旧错误|未提供详细原因/);
});
