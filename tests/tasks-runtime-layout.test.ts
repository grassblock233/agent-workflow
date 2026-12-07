import assert from 'node:assert/strict';
import test from 'node:test';
import {readRuntimeLayout, runtimeLayoutKey, saveRuntimeLayout, writeRuntimeLayout} from '../src/client/features/tasks/runtimeLayout.ts';

test('运行布局按工作区、运行、轮次保存，坏坐标和存储错误不阻止显示', t => {
    const values = new Map<string, string>();
    const storage = {getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value)};
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {value: {localStorage: storage}, configurable: true});
    t.after(() => previous ? Object.defineProperty(globalThis, 'window', previous) : Reflect.deleteProperty(globalThis, 'window'));
    const key = runtimeLayoutKey('ws', 'run', 1);
    const layout = {task: {x: -12.5, y: 32}};
    writeRuntimeLayout(key, layout);
    assert.deepEqual(readRuntimeLayout(key), layout);
    for (const other of [runtimeLayoutKey('other', 'run', 1), runtimeLayoutKey('ws', 'other', 1), runtimeLayoutKey('ws', 'run', 2)]) {
        assert.deepEqual(readRuntimeLayout(other), {});
    }
    const otherRound = runtimeLayoutKey('ws', 'run', 2);
    const arranged = {task: {x: 0, y: 166}, merge: {x: 0, y: 332}};
    saveRuntimeLayout(otherRound, arranged, layout);
    assert.deepEqual(readRuntimeLayout(otherRound), arranged, '重排覆盖当前轮次坐标，重新读取仍生效');
    assert.deepEqual(readRuntimeLayout(key), layout, '另一轮恢复手动坐标');
    values.set(key, '{"task":{"x":-12.5,"y":32},"bad":{"x":"32","y":0},"infinite":{"x":1e999,"y":0},"missing":null}');
    assert.deepEqual(readRuntimeLayout(key), layout);
    values.set(key, '{');
    assert.deepEqual(readRuntimeLayout(key), {});
    const denied = () => { throw new Error('storage unavailable'); };
    t.mock.method(storage, 'getItem', denied);
    t.mock.method(storage, 'setItem', denied);
    assert.doesNotThrow(() => writeRuntimeLayout(key, layout));
    assert.deepEqual(readRuntimeLayout(key), {});
});
