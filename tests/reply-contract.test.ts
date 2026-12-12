import test from 'node:test';
import assert from 'node:assert/strict';
import {ReplyFieldError, array, bool, field, object, text} from '../src/server/runs/reply-contract.ts';

const bad = (fn: () => unknown, path: string) => assert.throws(fn, (error: unknown) => error instanceof ReplyFieldError
    && error.path === path && error.status === 422);

test('text 去掉首尾空白并拒绝空文本', () => {
    assert.equal(text('  hello  ', 'name'), 'hello');
    bad(() => text('   ', 'name'), 'name');
    bad(() => text(42, 'name'), 'name');
});

test('bool 只接受布尔值', () => {
    assert.equal(bool(true, 'ok'), true);
    assert.equal(bool(false, 'ok'), false);
    bad(() => bool('true', 'ok'), 'ok');
    bad(() => bool(1, 'ok'), 'ok');
});

test('array 逐项解析并带出数组下标路径', () => {
    const numbers = (v: unknown, p: string) => {
        if (typeof v !== 'number') throw new ReplyFieldError(p, '需要数字', v);
        return v;
    };
    assert.deepEqual(array([1, 2], 'items', numbers), [1, 2]);
    bad(() => array([1, 'x'], 'items', numbers), 'items[1]');
    bad(() => array({}, 'items', numbers), 'items');
});

test('object 只接受普通对象，不接受数组', () => {
    assert.deepEqual(object({a: 1}, 'body'), {a: 1});
    bad(() => object([], 'body'), 'body');
    bad(() => object(null, 'body'), 'body');
});

test('field 失败时保留路径、约束与实际值', () => {
    assert.doesNotThrow(() => field(true, 'ok', '需要通过', null));
    assert.throws(() => field(false, 'goal', '需要非空文本', ''), (error: unknown) => error instanceof ReplyFieldError
        && error.path === 'goal' && error.constraint === '需要非空文本' && error.actual === '');
});
