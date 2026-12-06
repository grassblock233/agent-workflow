import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DiagnosticLog} from '../src/server/infrastructure/diagnostic-log.ts';
import {createDeepSeekClient} from '../src/server/infrastructure/deepseek.ts';

test('diagnostic log redacts secrets/reasoning and creates private local JSONL files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  try {
    const logger = new DiagnosticLog(join(root, 'weave.sqlite'), ['known-secret']);
    logger.write({kind: 'model', modelText: 'known-secret Bearer abcdef', reasoning_content: 'hidden',
      toolCalls: [{function: {arguments: '{"password":"oops","text":"known-secret"}'}}]});
    const file = join(root, 'logs', readdirSync(join(root, 'logs'))[0]);
    const content = readFileSync(file, 'utf8');
    const parsed = JSON.parse(content);
    assert.doesNotMatch(content, /known-secret|abcdef|oops|hidden/);
    assert.match(content, /\[REDACTED\]/);
    assert.equal(parsed.reasoning_content, '[OMITTED]');
    assert.equal(statSync(join(root, 'logs')).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('DeepSeek diagnostic logs completed final replies, tool arguments, usage and failures without request bodies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-diagnostics-'));
  try {
    const logger = new DiagnosticLog(join(root, 'weave.sqlite'), ['api-secret']);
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
