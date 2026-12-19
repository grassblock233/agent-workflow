import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiagnosticId, createLogger, redactText } from '../src/shared/log';

function temp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'weave desktop log '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lines(file: string): Record<string, any>[] {
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

test('诊断编号独立于日志文件生成', () => {
  const ids = new Set(Array.from({ length: 20 }, () => createDiagnosticId()));
  for (const id of ids) assert.match(id, /^[0-9A-F]{8}$/);
  assert.ok(ids.size > 1);
});

test('日志按字段与文本脱敏，不保存 init 凭据与 Cookie', (t) => {
  const dir = temp(t);
  const secret = 'super-secret-provider-value-123';
  const logger = createLogger({ directory: dir, name: 'desktop', knownSecrets: [secret] });
  logger.log('INFO', 'request', {
    credential: secret,
    'weave_session': 'abc',
    cookie: 'weave_session=abc123;',
    authorization: 'Bearer top-secret-token',
    init: secret,
    eventKey: 'event-key-1',
    note: `token ${secret} Bearer xyz789 weave_session=sess42 sk-1234567890abcdef`,
    long: 'x'.repeat(600),
  });
  const file = logger.file;
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = readFileSync(file, 'utf8');
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('Bearer xyz789'), false);
  assert.equal(text.includes('weave_session=sess42'), false);
  assert.equal(text.includes('sk-1234567890abcdef'), false);
  assert.equal(text.includes('top-secret-token'), false);
  const record = lines(file)[0];
  assert.equal(record.event, 'request');
  assert.equal(record.fields.credential, '[REDACTED]');
  assert.equal(record.fields.cookie, '[REDACTED]');
  assert.equal(record.fields.authorization, '[REDACTED]');
  assert.equal(record.fields.init, '[REDACTED]');
  assert.equal(record.fields.eventKey, 'event-key-1');
  assert.match(record.fields.note, /\[REDACTED\]/);
  assert.equal(record.fields.long.length, 513);
  assert.equal(record.fields.long.endsWith('…'), true);
});

test('日志按大小轮转并保留指定份数', (t) => {
  const dir = temp(t);
  const logger = createLogger({
    directory: dir,
    name: 'rotate',
    maxBytes: 320,
    keep: 3,
    now: () => 1_700_000_000_000,
  });
  for (let index = 0; index < 30; index += 1) {
    logger.log('INFO', 'record', { index, payload: 'x'.repeat(40) });
  }
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['rotate.1.log', 'rotate.2.log', 'rotate.log']);
  assert.equal(existsSync(join(dir, 'rotate.3.log')), false);
  for (const file of files) {
    assert.ok(statSync(join(dir, file)).size <= 320, file);
  }
  const all = files.flatMap((file) => lines(join(dir, file)));
  assert.ok(all.some((record) => record.fields.index === 29));
  assert.equal(all.some((record) => record.fields.index === 0), false);
});

test('日志目录不可写时不抛出，并通过回调报告', (t) => {
  const dir = temp(t);
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  const errors: unknown[] = [];
  const logger = createLogger({
    directory: blocked,
    name: 'desktop',
    onError: (error) => errors.push(error),
  });
  assert.doesNotThrow(() => logger.log('ERROR', 'failure', { code: 'TEST' }));
  assert.ok(errors.length >= 1);
});

test('redactText 不会把普通标识误判为秘密', () => {
  assert.equal(redactText('generation=abc project=weave'), 'generation=abc project=weave');
  assert.equal(redactText('Bearer abc.def', []), 'Bearer [REDACTED]');
});
