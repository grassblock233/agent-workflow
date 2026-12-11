import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DiagnosticLog} from '../src/server/infrastructure/diagnostic-log.ts';
import {createDeepSeekClient} from '../src/server/infrastructure/deepseek.ts';
import {Records} from '../src/server/infrastructure/storage.ts';
import {Context, Service} from '../src/server/application/run-service.ts';
import {text} from '../src/server/runs/reply-contract.ts';

const MiB = 1024 * 1024;

test('main-workflow diagnostics identify syntax, field paths and effective budgets without model text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-reply-diagnostics-'));
  const db = new Records(':memory:');
  try {
    const captures: Buffer[] = [], budgets: number[] = [];
    const log = new DiagnosticLog(join(root, 'weave.sqlite'), ['private-key'], bytes => captures.push(bytes));
    const candidates = ['{bad: "raw-syntax-secret"}', '{"text":["raw-field-secret private-key"]}', '{"text":"raw-valid-secret"}'];
    const client = createDeepSeekClient({endpoint: 'https://example.invalid', model: 'fake', apiKey: 'private-key',
      maxTokens: 12345, diagnosticLog: log, fetch: async (_url, init) => {
        budgets.push(JSON.parse(String(init?.body)).max_tokens);
        const chunk = {choices: [{index: 0, delta: {content: candidates.shift()}, finish_reason: 'stop'}]};
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      }});
    const service = new Service(db, client, undefined, log, 12345);
    const {workspaceId} = service.bind(root);
    const id = 'reply-diagnostics', graph = {nodes: [], edges: [], maxRoundsPerTopic: 3,
      agents: [{id: 'advisor', role: '顾问', task: '发言', prompt: '按议题发言'}]};
    db.put('run', id, {id, workspaceId, kind: 'analysis', status: 'running', phase: 'discussing', round: 1,
      graphVersion: 'analysis-default-2', graph, states: {}, input: {}, revision: 0});
    db.put('template', id, graph);
    const ctx = new Context(service, id);
    assert.equal(await ctx.model('speech', 'advisor', '返回 text', {}, undefined, undefined, raw => text(raw.text, 'text')),
      'raw-valid-secret');
    assert.deepEqual(budgets, [12345, 12345, 12345]);
    const output = Buffer.concat(captures).toString('utf8');
    assert.match(output, /json-format/);
    assert.match(output, /field-contract/);
    assert.match(output, /path：text/);
    assert.match(output, /maxTokens：12345/);
    assert.doesNotMatch(output, /raw-(?:syntax|field|valid)-secret|private-key/);
  } finally {
    db.db.close();
    rmSync(root, {recursive: true, force: true});
  }
});

test('all levels use identical, redacted UTF-8 text with bounded multiline records', () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  try {
    const captures: Buffer[] = [];
    const at = new Date(2026, 11, 7, 16, 58, 24);
    const logger = new DiagnosticLog(join(root, 'weave.sqlite'), ['known-secret'], bytes => captures.push(bytes), () => at);
    const levels = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const;
    for (const level of levels) logger.write(level, '中文日志', {runId: 'r1'});
    logger.write('TRACE', '模型诊断', {}, {modelText: '中文\nknown-secret Bearer abcdef',
      reasoning_content: 'hidden', arguments: {password: 'oops has spaces', input: 'safe'}});
    logger.write('DEBUG', '大记录', {}, '界'.repeat(MiB));
    const file = join(logger.root, 'diagnostic-2026-12-07.log');
    const content = readFileSync(file, 'utf8');
    assert.equal(content, Buffer.concat(captures).toString('utf8'));
    assert.deepEqual(content.split('\n').slice(0, levels.length),
      levels.map(level => `[16:58:24] [${level}] 中文日志 runId=r1`));
    assert.doesNotMatch(content, /known-secret|abcdef|oops|hidden|reasoning_content|\ufffd/);
    assert.match(content, /    modelText：\n    中文\n    \[REDACTED\] Bearer \[REDACTED\]/);
    assert.match(content, /\[REDACTED\]/);
    const originalSize = 3 * MiB + Buffer.byteLength('[16:58:24] [DEBUG] 大记录\n    \n');
    assert.ok(content.includes(`[已截断，截断前 ${originalSize} 字节]`));
    assert.ok(captures.at(-1)!.length <= MiB);
    if (process.platform !== 'win32') {
      assert.equal(statSync(logger.root).mode & 0o777, 0o700);
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('DeepSeek diagnostic logs completed final replies, tool arguments, usage and failures without request bodies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  try {
    const logger = new DiagnosticLog(join(root, 'weave.sqlite'), ['api-secret'], () => {});
    const complete = createDeepSeekClient({endpoint: 'https://example.invalid', apiKey: 'api-secret', model: 'test-model', diagnosticLog: logger,
      fetch: async () => new Response(`data: ${JSON.stringify({choices: [{index: 0, delta: {content: '{"token":"api-secret"}'}, finish_reason: 'stop'}], usage: {total_tokens: 7}})}\n\ndata: [DONE]\n\n`)});
    await complete({messages: [{role: 'user', content: 'do not log this prompt'}], tools: [], signal: new AbortController().signal,
      diagnosticContext: {correlationId: 'run-1:step-1', runId: 'run-1', stepKey: 'step-1', agentId: 'agent-1'}});
    const content = readFileSync(join(root, 'logs', readdirSync(join(root, 'logs'))[0]), 'utf8');
    assert.match(content, /test-model/);
    assert.match(content, /total_tokens/);
    assert.match(content, /run-1:step-1/);
    assert.match(content, /step-1/);
    assert.doesNotMatch(content, /api-secret|do not log this prompt/);
    assert.match(content, /\[REDACTED\]/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('run diagnostics follow commit and deduplication while SQLite keeps event summaries', () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  const captures: Buffer[] = [];
  const path = join(root, 'weave.sqlite');
  const logger = new DiagnosticLog(path, [], bytes => captures.push(bytes));
  const db = new Records(path, (id, event, details) => logger.runEvent(id, event, details));
  try {
    const output = (run: string) => db.log(run, 'result', {
      kind: 'tool', state: 'done', title: '工具执行完成', callId: run + '-call', phase: 'execution', round: 1, exitCode: 0
    }, {durationMs: 12, shell: {stdout: run + '\n第二行', stderr: '第三行'}, result: {ok: true}});
    const rollback = new Error('rollback');
    assert.throws(() => db.transaction(() => {
      output('rollback');
      assert.equal(captures.length, 0);
      throw rollback;
    }), error => error === rollback);
    assert.equal(captures.length, 0);
    for (const [beforeCommit, id] of ['first', 'second'].entries()) {
      db.transaction(() => {
        output(id);
        output(id);
        assert.equal(captures.length, beforeCommit);
      });
    }
    assert.equal(captures.length, 2);
    const content = Buffer.concat(captures).toString('utf8');
    for (const [index, id] of ['first', 'second'].entries()) {
      const record = captures[index].toString('utf8');
      assert.ok(record.includes(`callId=${id}-call`));
      assert.ok(record.includes('第二行'));
    }
    assert.doesNotMatch(content, /rollback/);
    assert.equal(readFileSync(join(logger.root, readdirSync(logger.root)[0]), 'utf8'), content);
    assert.equal(db.logs('first', 0).entries.length, 1);
    assert.doesNotMatch(JSON.stringify(db.logs('first', 0)), /stdout|stderr|durationMs|第二行/);
    const reopened = new Records(path, () => assert.fail('历史读取或重复事件不应输出'));
    try {
      const entry = db.logs('first', 0).entries[0];
      assert.equal(reopened.logs('first', 0).entries[0].id, entry.id);
      reopened.log('first', 'result', entry);
    } finally { reopened.db.close(); }
  } finally { db.db.close(); rmSync(root, {recursive: true, force: true}); }
});

test('local midnight, restarts, legacy files, rotation and retention use the same active naming', () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  try {
    let now = new Date();
    now.setHours(23, 59, 59, 0);
    const today = (at: Date) => [at.getFullYear(), ...[at.getMonth() + 1, at.getDate()].map(n => String(n).padStart(2, '0'))].join('-');
    const logger = () => new DiagnosticLog(join(root, 'weave.sqlite'), [], () => {}, () => now);
    const dir = logger().root;
    mkdirSync(dir);
    const stem = join(dir, 'diagnostic-' + today(now));
    const active = stem + '.log';
    writeFileSync(active, '{"old":true}\n');
    writeFileSync(stem + '-1.log', 'occupied\n');
    const expired = join(dir, 'diagnostic-2000-01-01-1.log');
    writeFileSync(expired, 'expired');
    utimesSync(expired, 0, 0);
    logger().write('INFO', '第一条');
    assert.equal(readFileSync(stem + '-2.log', 'utf8'), '{"old":true}\n');
    assert.equal(readFileSync(stem + '-1.log', 'utf8'), 'occupied\n');
    assert.ok(!readdirSync(dir).includes('diagnostic-2000-01-01-1.log'));
    logger().write('INFO', '重启追加');
    assert.match(readFileSync(active, 'utf8'), /第一条\n.*重启追加/);
    const recordBytes = Buffer.byteLength('[23:59:59] [INFO] 临界记录\n');
    truncateSync(active, 10 * MiB - recordBytes);
    logger().write('INFO', '临界记录');
    assert.equal(statSync(active).size, 10 * MiB);
    logger().write('INFO', '切卷后');
    assert.equal(statSync(stem + '-3.log').size, 10 * MiB);
    assert.match(readFileSync(active, 'utf8'), /切卷后/);

    const volumes = Array.from({length: 21}, (_, i) => {
      const path = join(dir, 'diagnostic-' + today(now) + '-' + (10 + i) + '.log');
      writeFileSync(path, '');
      truncateSync(path, 10 * MiB);
      const mtime = new Date(Date.now() - (30 - i) * 60_000);
      utimesSync(path, mtime, mtime);
      return path;
    });
    now.setDate(now.getDate() + 1);
    now.setHours(0, 0, 0, 0);
    logger().write('INFO', '跨日');
    assert.equal(readFileSync(join(dir, 'diagnostic-' + today(now) + '.log'), 'utf8'), '[00:00:00] [INFO] 跨日\n');
    assert.throws(() => statSync(volumes[0]), {code: 'ENOENT'});
    assert.ok(statSync(volumes.at(-1)!).isFile());
    assert.ok(readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0) <= 200 * MiB);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('a failed sink reports once to the healthy sink and subsequent records still arrive', () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  try {
    const captures: Buffer[] = [];
    const blocked = new DiagnosticLog(join(root, 'weave.sqlite'), [], bytes => captures.push(bytes));
    writeFileSync(blocked.root, 'file occupying log directory path');
    blocked.write('INFO', '开始');
    blocked.write('INFO', '完成');
    const terminal = Buffer.concat(captures).toString('utf8');
    assert.equal(terminal.match(/\[WARN\]/g)?.length, 1);
    assert.match(terminal, /开始\n.*日志文件写入失败.*\n[\s\S]*完成/);
    let attempts = 0;
    const logger = new DiagnosticLog(join(root, 'other', 'weave.sqlite'), [], () => {
      attempts++;
      throw new Error('broken terminal');
    });
    logger.write('INFO', '开始');
    logger.write('INFO', '完成');
    const file = readFileSync(join(logger.root, readdirSync(logger.root)[0]), 'utf8');
    assert.equal(attempts, 1);
    assert.equal(file.match(/\[WARN\]/g)?.length, 1);
    assert.match(file, /开始\n.*终端写入失败.*\n[\s\S]*完成/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('startup failures emit a fatal record and keep Node exit status', () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  try {
    const loader = process.execArgv.includes('--experimental-transform-types')
      ? ['--experimental-transform-types'] : ['--import', 'tsx'];
    const child = spawnSync(process.execPath, [...loader, 'src/server/index.ts', '--production'], {
      encoding: 'utf8', timeout: 15_000,
      env: {...process.env, PORT: 'invalid', DATA_PATH: join(root, 'weave.sqlite')}
    });
    assert.equal(child.status, 1, child.error?.message ?? child.stderr);
    const dir = join(root, 'logs');
    assert.equal(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'), child.stdout);
    assert.match(child.stdout, /\[FATAL\] 服务启动失败[\s\S]*PORT 必须/);
    assert.match(child.stderr, /PORT 必须/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('任务提交交接结果在终端与诊断文件一致，保留验收顺序并脱敏', () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  const captures: Buffer[] = [];
  const logger = new DiagnosticLog(join(root, 'weave.sqlite'), ['fixture-secret'], bytes => captures.push(bytes));
  try {
    const commit = '0123456789abcdef'.repeat(4);
    logger.runEvent('run-1', {id: 1, time: new Date().toISOString(), kind: 'effect', state: 'done',
      title: '完成工作区操作', phase: 'executing', round: 2, step: 'exec/2/r2_task/commit'},
      {result: {commit, summary: '修改页面\nfixture-secret', checks: ['第一项验收', '第二项验收 token=unlisted-token']}});
    const text = Buffer.concat(captures).toString('utf8');
    assert.match(text, /runId=run-1 step=exec\/2\/r2_task\/commit/);
    assert.ok(text.includes(commit));
    assert.match(text, /修改页面[\s\S]*\[REDACTED\][\s\S]*第一项验收[\s\S]*第二项验收 token=\[REDACTED\]/);
    assert.doesNotMatch(text, /fixture-secret|unlisted-token/);
    assert.equal(readFileSync(join(logger.root, readdirSync(logger.root)[0]), 'utf8'), text);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
