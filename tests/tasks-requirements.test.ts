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

test('历史顾问发言和当前小结渲染 Markdown 标题、表格和代码，同时隔离不可信 HTML', () => {
    const text = '## 可复核用例\n\n**暂停** 后保留 `25:00`。\n\n| 编号 | 期望 |\n| --- | --- |\n| R1 | 点击开始 |\n\n- 保留进度\n\n```js\nconst label = "25:00";\n```\n\n[参考](https://example.com)\n\n[危险](javascript:alert%281%29)\n\n<script>alert(1)</script>\n\n<img src="x" onerror="alert(1)">\n\n![示意图](https://example.com/pixel.png)';
    const html = markup({
        run: {...base, runId: 'markdown', phase: 'discussing', conversation: {questions: [], discussion: [
            {...discussion[2], text, order: 1},
            {id: 'summary', kind: 'summary', speakerId: 'host', pass: 2, stage: 'design', text: '**已确认**\n下一行', order: 2},
        ]}},
        graph: {...base, maxRoundsPerTopic: 3, agents, instances: [], nodes: [], edges: []}, questions: [],
    });
    assert.match(html, /<details[^>]*>[\s\S]*<h2>可复核用例<\/h2>[\s\S]*<\/details>/);
    assert.match(html, /<strong>暂停<\/strong>/);
    assert.match(html, /<code>25:00<\/code>/);
    assert.match(html, /<table><thead><tr><th>编号<\/th><th>期望<\/th>/);
    assert.match(html, /<td>R1<\/td><td>点击开始<\/td>/);
    assert.match(html, /<pre><code class="language-js">/);
    assert.match(html, /<strong>已确认<\/strong>\n下一行/);
    assert.match(html, /href="https:\/\/example.com" target="_blank" rel="noopener noreferrer"/);
    assert.doesNotMatch(html, /<script|<img|onerror=|href="javascript:/);
    assert.match(html, /<span>示意图<\/span>/);
});

test('切换视图与收起裁决保留未提交选项，新问题重新展开；两场讨论各自展示记录', async () => {
    const {JSDOM} = await import('jsdom');
    const {act} = await import('react');
    const {createRoot} = await import('react-dom/client');
    const dom = new JSDOM('<main></main>', {pretendToBeVisual: true});
    const {document} = dom.window;
    const globals = {window: dom.window, document, IS_REACT_ACT_ENVIRONMENT: true};
    const saved = Object.fromEntries(Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)]));
    Object.assign(globalThis, globals);
    const root = createRoot(document.querySelector('main')!);
    const snapshot: Snapshot = {
        run: {...base, runId: 'r', status: 'waiting', phase: 'reviewing', conversation: {questions: [], discussion: [
            ...discussion, {id: 'review', stage: 'review', pass: 1, speakerId: 'review_host', kind: 'verdict', text: '需补充验收条件'},
        ]}},
        graph: {...base, maxRoundsPerTopic: 3, agents, nodes: [], instances: [], edges: []},
        questions: [{id: 'q1', runId: 'r', kind: 'business', question: '是否离线？', items: [{question: '是否离线？', options: ['是', '否']}]}],
    };
    const render = (hidden = false) => act(() => root.render(createElement(RequirementsStage, {
        hidden, snapshot, loading: false, busy: false, error: '', onAnswer: assert.fail, onSaveDraft: async () => true,
        onDecision: assert.fail, onCancel: assert.fail, onResume: assert.fail, onRetry: assert.fail, onCopy: assert.fail,
        onHandoff: assert.fail, onOpenExecution: assert.fail, onEdit: assert.fail, onStart: assert.fail,
    })));
    const click = (selector: string) => act(() => document.querySelector<HTMLButtonElement>(selector)!.click());
    const panel = () => document.querySelector<HTMLElement>('[role=dialog]')!;
    try {
        await render();
        assert.match(document.body.textContent!, /需补充验收条件/);
        assert.doesNotMatch(document.body.textContent!, /建议放在标题下方/);
        assert.equal(panel().hidden, false);
        await click('.req-options button');
        await click('.panel-close');
        assert.equal(panel().hidden, true);
        await render(true);
        assert.ok(document.querySelector('.req[hidden]'));
        await render();
        await click('.disc-stage-tab');
        assert.match(document.body.textContent!, /建议放在标题下方/);
        assert.doesNotMatch(document.body.textContent!, /需补充验收条件/);
        assert.equal(panel().hidden, true);
        await click('.decision-dock');
        assert.equal(panel().querySelector('[aria-pressed=true]')?.textContent, '是');
        await click('.panel-close');
        snapshot.questions = [{...snapshot.questions[0], id: 'q2'}];
        await render();
        assert.equal(panel().hidden, false);
        assert.equal(panel().querySelector('[aria-pressed=true]'), null);
    } finally {
        await act(() => root.unmount());
        dom.window.close();
        Object.assign(globalThis, saved);
    }
});
