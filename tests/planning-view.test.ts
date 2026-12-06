import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {defaults, type Job, type Workflow} from '../src/shared/domain.ts';
import {planningLocked, planningSettings, stageIds, stageOf, stageStates, systemLinks} from '../src/shared/planning.ts';
import PlanningDetails from '../src/client/features/planning/components/PlanningDetails.tsx';
import {fixture} from './fixtures.ts';

const workflow = (): Workflow => {
    const requirement = {version: 1, text: '测试需求', images: []};
    return {id: 'planning-test', title: '阶段测试', version: 1, requirement, requirements: [requirement], revisions: [], layout: {}, createdAt: '2026-11-16', updatedAt: '2026-11-16'};
};
const job = (patch: Partial<Job> = {}): Job => ({id: 'job', status: 'analyzing', stage: 'pm', requirement: workflow().requirement, settings: structuredClone(defaults), feedback: '', answers: [], questions: [], issues: [], preview: '', usage: undefined, attempt: 1, createdAt: '2026-11-16', isRegeneration: false, ...patch});
const render = (w: Workflow, stage: 'pm' | 'orchestrator') => renderToStaticMarkup(createElement(PlanningDetails, {w, stage, onUpdate: () => {}, onError: () => {}}));

test('stage states distinguish upstream waits failures cancellation interruption and storage failure', () => {
    assert.deepEqual(stageStates(), {pm: '未开始', orchestrator: '未开始'});
    assert.deepEqual(stageStates(undefined, true), {pm: '已完成', orchestrator: '已完成'});
    for (const [status, expected] of [['analyzing', '进行中'], ['waiting', '等待处理'], ['failed', '失败'], ['cancelled', '已取消'], ['interrupted', '已中断']] as const) {
        assert.deepEqual(stageStates(job({status})), {pm: expected, orchestrator: '未开始'});
    }
    for (const [status, expected] of [['orchestrating', '进行中'], ['issues', '等待处理'], ['failed', '失败'], ['cancelled', '已取消'], ['interrupted', '已中断']] as const) {
        assert.deepEqual(stageStates(job({status, stage: 'orchestrator', pm: fixture.pm})), {pm: '已完成', orchestrator: expected});
    }
    for (const status of ['complete', 'save_failed'] as const) assert.deepEqual(stageStates(job({status, stage: 'save', result: fixture})), {pm: '已完成', orchestrator: '已完成'});
});

test('system links include exactly all roots without mutating business dependencies', () => {
    const plan = structuredClone(fixture);
    plan.pm.tasks = [structuredClone(plan.pm.tasks[0]), {...structuredClone(plan.pm.tasks[0]), id: 'ROOT2'}, {...structuredClone(plan.pm.tasks[0]), id: 'CHILD'}];
    plan.pm.tasks[0].dependsOn = [];
    plan.pm.tasks[1].dependsOn = [];
    plan.pm.tasks[2].dependsOn = [plan.pm.tasks[0].id];
    const original = structuredClone(plan);
    assert.deepEqual(systemLinks(plan), [{from: stageIds.pm, to: stageIds.orchestrator}, ...plan.pm.tasks.slice(0, 2).map(t => ({from: stageIds.orchestrator, to: t.id}))]);
    assert.deepEqual(plan, original);
    plan.pm.tasks[1].dependsOn = [plan.pm.tasks[0].id];
    assert.equal(systemLinks(plan).length, 2);
    assert.equal(stageOf(stageIds.pm), 'pm');
    assert.equal(stageOf(stageIds.orchestrator), 'orchestrator');
    assert.equal(stageOf('ordinary-task'), undefined);
});

test('stage settings are locked during generation and waits, not in terminal states', () => {
    for (const status of ['analyzing', 'orchestrating', 'waiting', 'issues'] as const) assert.equal(planningLocked(job({status})), true);
    for (const status of ['complete', 'failed', 'cancelled', 'interrupted', 'save_failed'] as const) assert.equal(planningLocked(job({status})), false);
});

test('displayed settings prefer local configuration over saved revision and defaults', () => {
    const w = workflow(), plan = structuredClone(fixture);
    plan.settings.pmPrompt = 'saved';
    w.revisions.push({id: 'r1', number: 1, plan, createdAt: w.createdAt});
    w.currentId = 'r1';
    assert.equal(planningSettings(w).pmPrompt, 'saved');
    w.planningSettings = {...defaults, pmPrompt: 'local'};
    const displayed = planningSettings(w);
    assert.equal(displayed.pmPrompt, 'local');
    displayed.pmPrompt = 'edited';
    assert.equal(planningSettings(w).pmPrompt, 'local');
    assert.equal(plan.settings.pmPrompt, 'saved');
});

test('stage details show only current public preview escaped and explicitly unvalidated', () => {
    const w = workflow();
    w.job = job({preview: '<script>public-output</script>'});
    const html = render(w, 'pm');
    assert.match(html, /本轮公开输出预览 · 未校验/);
    assert.ok(html.includes('&lt;script&gt;public-output&lt;/script&gt;'));
    assert.ok(!html.includes('<script>'));
    assert.ok(!render(w, 'orchestrator').includes('public-output'));
    w.job = job({status: 'failed', preview: 'stale preview'});
    assert.ok(!render(w, 'pm').includes('stale preview'));
    assert.match(render(w, 'pm'), /暂无本轮已校验结果/);
    w.job = job({status: 'save_failed', stage: 'save', pm: fixture.pm, result: fixture});
    assert.match(render(w, 'orchestrator'), /重试保存（不调用模型）/);
});
