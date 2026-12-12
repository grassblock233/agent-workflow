import test from 'node:test';
import assert from 'node:assert/strict';
import {publicDiscussion} from '../src/server/runs/conversation.ts';
import type {Records} from '../src/server/infrastructure/storage.ts';
import type {Run} from '../src/server/runs/types.ts';

function setup() {
    const values = new Map<string, unknown>();
    const db = {get: (bucket: string, id: string) => values.get(`${bucket}/${id}`)} as unknown as Records;
    const run = {id: 'r1', round: 2, graph: {
        nodes: [{id: 'a', kind: 'participant'}, {id: 'b', kind: 'participant'}],
        maxRoundsPerTopic: 2,
    }} as unknown as Run;
    const put = (key: string, value: unknown) => values.set(`value/r1/reply/${key}`, value);
    return {db, run, put};
}

function discussion(put: (key: string, value: unknown) => void, pass = 1) {
    put(`${pass}/host/agenda`, {topics: ['议题']});
    put(`${pass}/review_host/agenda`, {topics: ['复核议题']});
    put(`${pass}/host/0/1/select`, {speakers: ['a', 'b']});
    put(`${pass}/host/0/1/a`, {text: 'A 的观点'});
    put(`${pass}/host/0/1/b`, {text: 'B 的观点'});
    put(`${pass}/host/0/1/decide`, {converged: true, summary: '讨论结论'});
}

test('完整一轮讨论投影为议程、点名、发言、结论和裁决', () => {
    const {db, run, put} = setup();
    discussion(put);
    put('verdict/1', {passed: true, issues: [], suggestions: []});
    assert.deepEqual(publicDiscussion(db, run, 1).map(e => e.kind),
        ['agenda', 'selection', 'speech', 'speech', 'summary', 'agenda', 'verdict']);
});

test('firstPass 可以跳过旧轮次', () => {
    const {db, run, put} = setup();
    discussion(put, 1);
    assert.deepEqual(publicDiscussion(db, run, 2), []);
});

test('缺少议程时不产出任何讨论事件', () => {
    const {db, run} = setup();
    assert.deepEqual(publicDiscussion(db, run, 1), []);
});

test('点名重复或包含非成员时跳过该轮', () => {
    for (const speakers of [['a', 'a'], ['a', 'outsider']]) {
        const {db, run, put} = setup();
        put('1/host/agenda', {topics: ['议题']});
        put('1/host/0/1/select', {speakers});
        assert.deepEqual(publicDiscussion(db, run, 1).map(e => e.kind), ['agenda']);
    }
});

test('审查未通过时裁决文案包含返工问题', () => {
    const {db, run, put} = setup();
    put('1/review_host/agenda', {topics: ['复核议题']});
    put('verdict/1', {passed: false, issues: ['缺少离线说明'], suggestions: ['可补充示例']});
    const result = publicDiscussion(db, run, 1);
    assert.equal(result.length, 2);
    assert.equal(result[1].kind, 'verdict');
    assert.match(result[1].text!, /规格需返工/);
    assert.match(result[1].text!, /缺少离线说明/);
});

test('审查通过时裁决文案不含返工字样', () => {
    const {db, run, put} = setup();
    put('1/review_host/agenda', {topics: ['复核议题']});
    put('verdict/1', {passed: true, issues: [], suggestions: []});
    const result = publicDiscussion(db, run, 1);
    assert.equal(result.length, 2);
    assert.match(result[1].text!, /规格审查通过/);
    assert.doesNotMatch(result[1].text!, /规格需返工/);
});
