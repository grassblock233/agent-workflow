import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {loadConfig, modelOutputBudget} from '../src/server/config.ts';

function setup(t: test.TestContext) {
    const root = mkdtempSync(resolve(tmpdir(), 'weave-config-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    return root;
}

test('configuration defaults to port 3000 without an env file', t => {
    const root = setup(t);
    assert.deepEqual(loadConfig(root, {}), {port: 3000, dataPath: resolve(root, 'data/weave.sqlite')});
});

test('project env loads API key, port, and model settings', t => {
    const root = setup(t), env: NodeJS.ProcessEnv = {};
    writeFileSync(resolve(root, '.env'), 'DEEPSEEK_API_KEY=local-test-key\nPORT=8080\nDATA_PATH=custom/workflows.sqlite\nMODEL_TIMEOUT_MS=60000\n');
    assert.deepEqual(loadConfig(root, env), {port: 8080, dataPath: resolve(root, 'custom/workflows.sqlite')});
    assert.equal(env.DEEPSEEK_API_KEY, 'local-test-key');
    assert.equal(env.MODEL_TIMEOUT_MS, '60000');
});

test('explicit process environment takes precedence over env file', t => {
    const root = setup(t);
    writeFileSync(resolve(root, '.env'), 'DEEPSEEK_API_KEY=file-test-key\nPORT=8080\n');
    const env = {DEEPSEEK_API_KEY: 'shell-test-key', PORT: '3001', DATA_PATH: ':memory:'};
    assert.deepEqual(loadConfig(root, env), {port: 3001, dataPath: ':memory:'});
    assert.equal(env.DEEPSEEK_API_KEY, 'shell-test-key');
});

test('configuration resolves env from the supplied root, not the working directory', t => {
    const root = setup(t), elsewhere = setup(t);
    writeFileSync(resolve(root, '.env'), 'DEEPSEEK_API_KEY=project-test-key\nPORT=8080\n');
    writeFileSync(resolve(elsewhere, '.env'), 'DEEPSEEK_API_KEY=wrong-test-key\nPORT=9000\n');
    const previousCwd = process.cwd(), env: NodeJS.ProcessEnv = {};
    try {
        process.chdir(elsewhere);
        assert.deepEqual(loadConfig(root, env), {port: 8080, dataPath: resolve(root, 'data/weave.sqlite')});
        assert.equal(env.DEEPSEEK_API_KEY, 'project-test-key');
    } finally {
        process.chdir(previousCwd);
    }
});

test('invalid ports fail with a clear configuration error', t => {
    const root = setup(t);
    for (const PORT of ['not-a-port', '0', '-1', '65536', '3000.5', ' ']) {
        assert.throws(() => loadConfig(root, {PORT}), /PORT 必须是 1 到 65535 之间的整数/);
    }
});

test('env read errors are not silently ignored', t => {
    const root = setup(t);
    mkdirSync(resolve(root, '.env'));
    assert.throws(() => loadConfig(root, {}));
});

test('main workflow output budget validates the effective environment value', t => {
    const original = process.env.MODEL_MAX_TOKENS;
    t.after(() => {
        if (original === undefined) delete process.env.MODEL_MAX_TOKENS;
        else process.env.MODEL_MAX_TOKENS = original;
    });
    delete process.env.MODEL_MAX_TOKENS;
    assert.equal(modelOutputBudget(), 32_768);
    process.env.MODEL_MAX_TOKENS = '12345';
    assert.equal(modelOutputBudget(), 12_345);
    assert.equal(modelOutputBudget('1'), 1);
    assert.equal(modelOutputBudget('393216'), 393_216);
    for (const value of ['', ' ', '0', '-1', '1.5', '393217', 'Infinity', 'NaN', '0x10']) {
        assert.throws(() => modelOutputBudget(value), /MODEL_MAX_TOKENS/);
    }
});
