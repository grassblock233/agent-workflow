import test from 'node:test';
import assert from 'node:assert/strict';
import {defaults, validate} from '../src/server/runs/diagram.ts';
import type {Diagram} from '../src/server/runs/types.ts';

type Kind = 'analysis' | 'execution';
const fresh = (kind: Kind): Diagram => structuredClone(defaults(kind));
const fails = (fn: () => unknown, message: string) => assert.throws(fn, (error: unknown) => error instanceof Error && error.message.includes(message));
const executorGraph = (): Diagram => {
    const d = fresh('execution');
    d.nodes.push({id: 'alice', kind: 'executor', agentId: 'alice'}, {id: 'bob', kind: 'executor', agentId: 'bob'});
    d.agents.push({id: 'alice', role: '实现者 A', prompt: '实现 A', task: '实现 A'}, {id: 'bob', role: '实现者 B', prompt: '实现 B', task: '实现 B'});
    return d;
};

test('默认分析图与执行图都能通过校验', () => {
    assert.equal(validate('analysis', fresh('analysis')).maxRoundsPerTopic, 3);
    assert.equal(validate('execution', fresh('execution')).nodes.length, 4);
});

test('合法执行图可以包含执行者节点', () => {
    const d = executorGraph();
    d.edges.push({from: 'planner', to: 'alice'}, {from: 'alice', to: 'bob'}, {from: 'bob', to: 'merge'});
    assert.equal(validate('execution', d).nodes.filter(n => n.kind === 'executor').length, 2);
});

test('不能删除必经关口节点', () => {
    const d = fresh('analysis');
    d.nodes = d.nodes.filter(n => n.id !== 'publish');
    fails(() => validate('analysis', d), '不能删除必经关口');
});

test('节点 id 不能重复', () => {
    const d = fresh('analysis');
    d.nodes.push({...d.nodes[0]});
    fails(() => validate('analysis', d), '节点或 Agent 重复／悬空');
});

test('连线不能重复', () => {
    const d = fresh('analysis');
    d.edges.push({...d.edges[0]});
    fails(() => validate('analysis', d), '连线重复');
});

test('执行任务之间不能成环', () => {
    const d = executorGraph();
    d.edges.push({from: 'planner', to: 'alice'}, {from: 'alice', to: 'bob'}, {from: 'bob', to: 'alice'});
    fails(() => validate('execution', d), '任务依赖不能成环');
});

test('分析流程的议题轮限不能超过 3', () => {
    const d = fresh('analysis');
    d.maxRoundsPerTopic = 4;
    fails(() => validate('analysis', d), '无效议题轮限');
});

test('不能重定义固定路由的结果', () => {
    const d = fresh('analysis');
    const edge = d.edges.find(e => e.from === 'host' && e.to === 'review_host')!;
    edge.outcome = 'wrong';
    fails(() => validate('analysis', d), '不能重定义固定路由结果');
});

test('Agent 必须与节点一一对应', () => {
    const d = fresh('analysis');
    d.agents[0].id = 'other';
    fails(() => validate('analysis', d), 'Agent 与节点须一一关联');
});

test('控制节点不能绑定 Agent', () => {
    const d = fresh('analysis');
    Object.assign(d.nodes.find(n => n.id === 'publish')!, {agentId: 'publish'});
    fails(() => validate('analysis', d), '控制节点不能绑定 Agent');
});

test('讨论组必须有 2–3 位顾问', () => {
    const d = fresh('analysis');
    d.nodes.push({id: 'ux', kind: 'participant', agentId: 'ux'});
    d.agents.push({id: 'ux', role: '体验顾问', prompt: '体验判断', task: '检查体验'});
    d.edges.push({from: 'host', to: 'ux'}, {from: 'ux', to: 'host'});
    fails(() => validate('analysis', d), '群聊须有 2–3 位不同顾问');
});
