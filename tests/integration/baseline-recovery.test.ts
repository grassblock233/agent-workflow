/**
 * Recovery assertions against the frozen P0 baseline sample in tests/fixtures/baseline/.
 *
 * The sample was produced by commit e59dfbb. Tests copy it to a temporary directory and only
 * relocate the placeholder fixture root (`/tmp/weave-baseline-fixture`) in JSON files and SQLite
 * JSON columns. All ids, revisions, event high-water marks and command keys come from
 * metadata.json so the same assertions keep working after the package split.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import type { Model } from '@weave/llm-api';
import { answer, call, scripted } from '../fixtures/model';
import {
  FIXTURE_ROOT,
  relocateDatabase,
  relocateJsonTree,
  relocateText,
} from '../fixtures/baseline/relocate';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/baseline', import.meta.url));

type EventLine = { seq: number; type: string };
type RunLine = {
  runId: string;
  status: string;
  title: string;
  workflowId: string;
  workflowVersion: number;
  workspaceId: string;
  version: number;
  lastEventSeq: number;
  pending: number;
  createdAt: string;
  updatedAt: string;
};
type AnswerPayload = Record<string, { text: string }>;
type BaselineMetadata = {
  format: string;
  baselineCommit: string;
  root: string;
  project: {
    id: string;
    name: string;
    path: string;
    workflows: { id: string; version: number }[];
    agents: { id: string; versions: number[]; pinnedVersion: number }[];
    modules: { id: string; version: number }[];
  };
  completedRun: RunLine & {
    startInputs: AnswerPayload;
    output: { text?: string };
    writtenFile: { path: string; content: string };
    operations: { id: string; kind: string; status: string; version: number }[];
    events: EventLine[];
  };
  waitingRun: RunLine & {
    startInputs: AnswerPayload;
    pinnedRole: { id: string; version: number };
    interaction: {
      id: string;
      kind: string;
      title: string;
      status: string;
      revision: number;
      question: { id: string; type: string; question: string };
    };
    events: EventLine[];
  };
  commandReceipt: {
    subject: string;
    command: string;
    target: string;
    key: string;
    body: Record<string, unknown>;
    reply: Record<string, unknown>;
  };
  lostNotification: {
    runId: string;
    interactionId: string;
    questionId: string;
    answer: AnswerPayload;
    answeredRevision: number;
    answerVersion: number;
    answerLastEventSeq: number;
    dbRowStatus: string;
    runStatus: string;
    interactionStatus: string;
    events: EventLine[];
    eventsAfterAnswer: EventLine[];
  };
  recovery: {
    clean: {
      answer: AnswerPayload;
      expectedOutput: { text: string };
      rolePrompt: { version: number; marker: string; newerMarker: string };
    };
    lost: {
      expectedOutput: { text: string };
    };
  };
};

const metadata = JSON.parse(readFileSync(join(FIXTURE_DIR, 'metadata.json'), 'utf8')) as BaselineMetadata;
const projectId = metadata.project.id;
const completedRunId = metadata.completedRun.runId;
const waitingRunId = metadata.waitingRun.runId;
const interaction = metadata.waitingRun.interaction;
const baselineHighWater = metadata.waitingRun.lastEventSeq;
const continuation = answer('已按确认完成', call('finish_task'));

type Transport = ReturnType<typeof scripted>;
type Fixture = { root: string; project: string; stateDir: string; db: string };

/** One cleanup hook per test: close servers/services in reverse order, then remove temp dirs. */
function harness(t: TestContext) {
  const dirs: string[] = [];
  const tasks: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const task of tasks.reverse()) {
      try {
        await task();
      } catch {
        // A test may already have closed the service or server.
      }
    }
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  return {
    tempDir(prefix: string) {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    service(service: Service) {
      tasks.push(() => service.close());
      return service;
    },
    server<T extends { close: () => Promise<void> }>(server: T) {
      tasks.push(() => server.close());
      return server;
    },
  };
}

function openService(paths: { db: string; stateDir: string }, transport?: Transport) {
  return new Service({
    filename: paths.db,
    stateDir: paths.stateDir,
    ...(transport
      ? { client: (requested: Model) => ({ ...transport.client, model: requested }) }
      : {}),
  });
}

/** Copy project directories, SQLite file and state directory, relocating absolute paths. */
function copyFixture(h: ReturnType<typeof harness>, kind: 'clean' | 'lost-notification'): Fixture {
  const root = h.tempDir('weave baseline recovery ');
  const project = join(root, 'project');
  const stateDir = join(root, 'local');
  const db = join(root, 'state.db');
  cpSync(join(FIXTURE_DIR, kind, 'project'), project, { recursive: true });
  cpSync(join(FIXTURE_DIR, kind, 'stateDir'), stateDir, { recursive: true });
  cpSync(join(FIXTURE_DIR, kind, 'state.db'), db);
  relocateJsonTree(project, FIXTURE_ROOT, root);
  relocateJsonTree(stateDir, FIXTURE_ROOT, root);
  relocateDatabase(db, FIXTURE_ROOT, root);
  return { root, project, stateDir, db };
}

/** Copy only the project directory; the database and state directory stay empty. */
function copyProjectOnly(h: ReturnType<typeof harness>): Fixture {
  const root = h.tempDir('weave baseline readonly ');
  const project = join(root, 'project');
  cpSync(join(FIXTURE_DIR, 'clean', 'project'), project, { recursive: true });
  relocateJsonTree(project, FIXTURE_ROOT, root);
  return { root, project, stateDir: join(root, 'local'), db: join(root, 'fresh.db') };
}

async function serve(service: Service) {
  const server = createHttp(service).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('NO_ADDRESS');
  const base = 'http://127.0.0.1:' + address.port + '/api/v1/';
  const auth = await fetch(base + 'session');
  const headers: Record<string, string> = {
    Cookie: auth.headers.get('set-cookie')!.split(';')[0],
    'X-Weave-CSRF': (await auth.json()).csrf,
    'Content-Type': 'application/json',
  };
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { base, headers, close };
}

function contiguous(events: { seq: number }[]) {
  return events.every((event, index) => event.seq === index + 1);
}

function countType(events: { type: string }[], type: string) {
  return events.filter((event) => event.type === type).length;
}

/** Read persisted SSE frames from the given cursor until `until` arrives. */
async function sseIds(base: string, cookie: string, runId: string, after: number, until: number) {
  const response = await fetch(base + 'runs/' + runId + '/events?after=' + after, {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (!text.includes('id: ' + until + '\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
}

// ---------------------------------------------------------------------------
// (a) same-machine recovery: waiting run continues, completed run is not redispatched
// ---------------------------------------------------------------------------

test('干净副本恢复：等待运行按原修订继续，已完成运行不重派发，旧角色版本保留', async (t) => {
  const h = harness(t);
  const fixture = copyFixture(h, 'clean');
  const transport = scripted(continuation);
  const first = h.service(openService(fixture, transport));

  first.recover();
  await first.idle();

  // The copied state directory follows the relocated project.
  assert.equal(first.projects.recent()[0]?.path, fixture.project);
  assert.equal(first.db.runs().length, 2);
  assert.deepEqual(
    first.projects.runs(projectId).map((row) => row.id).sort(),
    [completedRunId, waitingRunId].sort(),
  );

  // The completed run keeps its final checkpoint and does not call the model again.
  const completedBefore = first.snapshot(completedRunId);
  assert.equal(completedBefore.status, 'completed');
  assert.equal(completedBefore.version, metadata.completedRun.version);
  assert.equal(completedBefore.lastEventSeq, metadata.completedRun.lastEventSeq);
  assert.equal(completedBefore.output?.text, metadata.completedRun.output.text);
  assert.equal(completedBefore.operations[0]?.id, metadata.completedRun.operations[0].id);
  assert.equal(completedBefore.operations[0]?.status, metadata.completedRun.operations[0].status);
  const completedEvents = first.db.events(completedRunId, 0);
  assert.deepEqual(
    completedEvents.map((event) => [event.seq, event.type]),
    metadata.completedRun.events.map((event) => [event.seq, event.type]),
  );
  assert.equal(
    readFileSync(join(fixture.project, metadata.completedRun.writtenFile.path), 'utf8'),
    metadata.completedRun.writtenFile.content,
  );
  assert.equal(transport.requests.length, 0);

  // The waiting run is still waiting at the recorded interaction revision.
  const waitingBefore = first.snapshot(waitingRunId);
  assert.equal(waitingBefore.status, 'waiting');
  assert.equal(waitingBefore.version, metadata.waitingRun.version);
  assert.equal(waitingBefore.lastEventSeq, baselineHighWater);
  assert.equal(waitingBefore.pending, 1);
  const pending = waitingBefore.interactions.find((item) => item.id === interaction.id);
  assert.ok(pending, 'pending interaction missing');
  assert.equal(pending.status, interaction.status);
  assert.equal(pending.revision, interaction.revision);
  assert.equal(pending.questions[0]?.id, interaction.question.id);
  assert.equal(pending.questions[0]?.question, interaction.question.question);
  const waitingEvents = first.db.events(waitingRunId, 0);
  assert.deepEqual(
    waitingEvents.map((event) => [event.seq, event.type]),
    metadata.waitingRun.events.map((event) => [event.seq, event.type]),
  );
  assert.ok(contiguous(waitingEvents));

  // A stale revision is rejected without consuming anything.
  assert.throws(
    () => first.answer(interaction.id, interaction.revision + 1, metadata.recovery.clean.answer),
    /INTERACTION_CONFLICT/,
  );
  assert.equal(first.snapshot(waitingRunId).version, metadata.waitingRun.version);
  assert.equal(transport.requests.length, 0);

  // Answer with the original revision; the run continues exactly once.
  first.answer(interaction.id, interaction.revision, metadata.recovery.clean.answer);
  await first.idle();
  const waitingAfter = first.snapshot(waitingRunId);
  assert.equal(waitingAfter.status, 'completed', waitingAfter.reason);
  assert.equal(waitingAfter.output?.text, metadata.recovery.clean.expectedOutput.text);
  const consumed = waitingAfter.interactions.find((item) => item.id === interaction.id);
  assert.equal(consumed?.status, 'Consumed');
  assert.equal(transport.requests.length, 1);
  const requestText = JSON.stringify(transport.requests[0]);
  assert.ok(requestText.includes(metadata.recovery.clean.rolePrompt.marker), 'pinned role v1 prompt missing');
  assert.equal(
    requestText.includes(metadata.recovery.clean.rolePrompt.newerMarker),
    false,
    'continuation used the newer role version',
  );
  assert.ok(requestText.includes('继续执行'), 'answer text was not delivered to the model');

  // The completed run stayed untouched while the waiting run advanced.
  const completedAfter = first.snapshot(completedRunId);
  assert.equal(completedAfter.version, metadata.completedRun.version);
  assert.equal(completedAfter.lastEventSeq, metadata.completedRun.lastEventSeq);
  assert.deepEqual(
    first.db.events(completedRunId, 0).map((event) => [event.seq, event.type]),
    metadata.completedRun.events.map((event) => [event.seq, event.type]),
  );

  // Events after the baseline high-water are contiguous and contain one answer event.
  const afterEvents = first.db.events(waitingRunId, 0);
  assert.ok(contiguous(afterEvents));
  assert.equal(afterEvents.length, waitingAfter.lastEventSeq);
  assert.equal(countType(afterEvents, 'interaction.answered'), 1);
  const newSeqs = afterEvents.filter((event) => event.seq > baselineHighWater).map((event) => event.seq);
  assert.equal(newSeqs[0], baselineHighWater + 1);

  // Reconnect the event stream from the baseline high-water and read the replay without gaps.
  const server = h.server(await serve(first));
  const replay = await sseIds(
    server.base,
    server.headers.Cookie,
    waitingRunId,
    baselineHighWater,
    waitingAfter.lastEventSeq,
  );
  assert.deepEqual(replay, newSeqs);

  // A second process sees the terminal run; it neither consumes the answer again nor calls the model.
  const finalVersion = waitingAfter.version;
  const finalSeq = waitingAfter.lastEventSeq;
  const finalRevision = consumed!.revision;
  await server.close();
  await first.close();
  const idleTransport = scripted();
  const second = h.service(openService(fixture, idleTransport));
  second.recover();
  await second.idle();
  const waitingRestart = second.snapshot(waitingRunId);
  assert.equal(waitingRestart.status, 'completed');
  assert.equal(waitingRestart.version, finalVersion);
  assert.equal(waitingRestart.lastEventSeq, finalSeq);
  assert.equal(waitingRestart.interactions.find((item) => item.id === interaction.id)?.status, 'Consumed');
  assert.equal(waitingRestart.interactions.find((item) => item.id === interaction.id)?.revision, finalRevision);
  assert.equal(second.db.events(waitingRunId, 0).length, finalSeq);
  assert.equal(idleTransport.requests.length, 0);
  assert.equal(second.snapshot(completedRunId).version, metadata.completedRun.version);
  assert.equal(second.snapshot(completedRunId).lastEventSeq, metadata.completedRun.lastEventSeq);
});

// ---------------------------------------------------------------------------
// (b) legacy command receipt replay and cross-project database isolation
// ---------------------------------------------------------------------------

test('旧版命令回执：原键原载荷重放读到旧回执且不新增运行，另一工程不能读取或删除本工程记录', async (t) => {
  const h = harness(t);
  const fixture = copyFixture(h, 'clean');
  const transport = scripted();
  const service = h.service(openService(fixture, transport));
  service.recover();
  await service.idle();
  const server = h.server(await serve(service));
  const post = (body: unknown, key: string) =>
    fetch(server.base + 'runs', {
      method: 'POST',
      headers: { ...server.headers, 'Idempotency-Key': key },
      body: JSON.stringify(body),
    });

  assert.equal(service.db.runs().length, 2);
  assert.equal(service.projects.runs(projectId).length, 2);

  // The old receipt was stored when the run was still running; replay returns that exact reply.
  const firstReplay = await post(metadata.commandReceipt.body, metadata.commandReceipt.key);
  assert.equal(firstReplay.status, 200);
  const reply = (await firstReplay.json()) as Record<string, unknown>;
  assert.deepEqual(reply, metadata.commandReceipt.reply);
  assert.equal(reply.status, 'running');
  assert.equal(reply.runId, completedRunId);
  assert.equal(service.db.runs().length, 2);
  assert.equal(service.projects.runs(projectId).length, 2);
  const completed = service.snapshot(completedRunId);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.version, metadata.completedRun.version);
  assert.equal(completed.lastEventSeq, metadata.completedRun.lastEventSeq);
  assert.equal(transport.requests.length, 0);

  // The same key with a different payload is a conflict and creates nothing.
  const conflict = await post(
    { ...metadata.commandReceipt.body, title: '另一个标题' },
    metadata.commandReceipt.key,
  );
  assert.equal(conflict.status, 409);
  assert.equal(((await conflict.json()) as { code?: string }).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(service.db.runs().length, 2);

  // Replaying the original request still returns the same old receipt.
  const secondReplay = await post(metadata.commandReceipt.body, metadata.commandReceipt.key);
  assert.equal(secondReplay.status, 200);
  assert.deepEqual(await secondReplay.json(), metadata.commandReceipt.reply);
  assert.equal(service.db.runs().length, 2);

  // A second project must not read or delete a database run that belongs to the fixture project.
  const otherPath = join(fixture.root, 'other-project');
  mkdirSync(otherPath, { recursive: true });
  const other = service.projects.create({ name: '另一工程', path: otherPath, templateId: 'blank' });
  assert.notEqual(other.id, projectId);
  const otherRuns = await fetch(server.base + 'projects/' + other.id + '/runs', {
    headers: server.headers,
  });
  assert.equal(otherRuns.status, 200);
  assert.deepEqual(await otherRuns.json(), []);
  const otherView = await fetch(server.base + 'projects/' + other.id + '/runs/' + completedRunId, {
    headers: server.headers,
  });
  assert.equal(otherView.status, 404);
  assert.equal(((await otherView.json()) as { code?: string }).code, 'RUN_NOT_FOUND');
  const otherDelete = await fetch(server.base + 'projects/' + other.id + '/runs/' + completedRunId, {
    method: 'DELETE',
    headers: server.headers,
  });
  assert.equal(otherDelete.status, 404);
  assert.equal(((await otherDelete.json()) as { code?: string }).code, 'RUN_NOT_FOUND');
  assert.equal(service.db.runs().length, 2);
  assert.equal(service.snapshot(completedRunId).status, 'completed');
  assert.equal(
    existsSync(join(fixture.project, '.weave', 'runs', completedRunId + '.json')),
    true,
  );
  assert.equal(transport.requests.length, 0);
});

// ---------------------------------------------------------------------------
// (c) project directory only + empty database: read-only history, no scheduling
// ---------------------------------------------------------------------------

test('空数据库只读历史：live:false、轨迹过滤、镜像不能恢复调度，同 ID 其他工程返回 RUN_NOT_FOUND', async (t) => {
  const h = harness(t);
  const fixture = copyProjectOnly(h);
  const service = h.service(openService(fixture));
  service.recover();
  await service.idle();
  assert.equal(service.db.runs().length, 0, 'mirror files must not be recovered into the database');
  const server = h.server(await serve(service));

  const opened = await fetch(server.base + 'projects/open', {
    method: 'POST',
    headers: server.headers,
    body: JSON.stringify({ path: fixture.project }),
  });
  assert.equal(opened.status, 200);
  const project = (await opened.json()) as { id: string };
  assert.equal(project.id, projectId);

  // Both historical runs are listed as file-only records.
  const list = (await (
    await fetch(server.base + 'projects/' + projectId + '/runs', { headers: server.headers })
  ).json()) as { id: string; live: boolean; status: string }[];
  assert.deepEqual(
    list.map((row) => [row.id, row.live, row.status]).sort(),
    [
      [completedRunId, false, 'completed'],
      [waitingRunId, false, 'waiting'],
    ].sort(),
  );

  const completed = (await (
    await fetch(server.base + 'projects/' + projectId + '/runs/' + completedRunId, {
      headers: server.headers,
    })
  ).json()) as {
    live: boolean;
    status: string;
    workflowId: string;
    output?: { text?: string };
    workspace: { path: string };
  };
  assert.equal(completed.live, false);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.workflowId, metadata.completedRun.workflowId);
  assert.equal(completed.output?.text, metadata.completedRun.output.text);
  assert.equal(completed.workspace.path, fixture.project);

  const waiting = (await (
    await fetch(server.base + 'projects/' + projectId + '/runs/' + waitingRunId, {
      headers: server.headers,
    })
  ).json()) as {
    live: boolean;
    status: string;
    pending: number;
    interactions: { id: string; status: string; revision: number }[];
  };
  assert.equal(waiting.live, false);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.pending, 1);
  const mirrored = waiting.interactions.find((item) => item.id === interaction.id);
  assert.equal(mirrored?.status, 'Pending');
  assert.equal(mirrored?.revision, interaction.revision);

  // Trace history is available from the mirror and keeps node pagination/filtering.
  const full = (await (
    await fetch(server.base + 'projects/' + projectId + '/runs/' + completedRunId + '/trace', {
      headers: server.headers,
    })
  ).json()) as { entries: { id: string; type: string; nodeInvocationId: string }[]; more: boolean; next: number };
  assert.ok(full.entries.length > 1, 'completed mirror trace is empty');
  assert.equal(full.more, false);
  assert.equal(full.next, full.entries.length);
  assert.ok(full.entries.some((entry) => entry.type === 'invocation'));
  const nodeId = full.entries.find((entry) => entry.type === 'invocation')!.nodeInvocationId;
  const filtered = (await (
    await fetch(
      server.base +
        'projects/' +
        projectId +
        '/runs/' +
        completedRunId +
        '/trace?node=' +
        encodeURIComponent(nodeId),
      { headers: server.headers },
    )
  ).json()) as { entries: { nodeInvocationId: string }[] };
  assert.ok(filtered.entries.length > 0);
  assert.ok(filtered.entries.every((entry) => entry.nodeInvocationId === nodeId));
  const page = (await (
    await fetch(
      server.base + 'projects/' + projectId + '/runs/' + completedRunId + '/trace?after=0&limit=1',
      { headers: server.headers },
    )
  ).json()) as { entries: unknown[]; more: boolean; next: number };
  assert.equal(page.entries.length, 1);
  assert.equal(page.more, true);
  assert.equal(page.next, 1);

  // Empty database: no live run, no events, and the answer command cannot reach a mirror.
  const liveRun = await fetch(server.base + 'runs/' + completedRunId, { headers: server.headers });
  assert.equal(liveRun.status, 404);
  const liveEvents = await fetch(server.base + 'runs/' + waitingRunId + '/events?after=0', {
    headers: server.headers,
  });
  assert.equal(liveEvents.status, 404);
  const answerAttempt = await fetch(server.base + 'interactions/' + interaction.id + '/answer', {
    method: 'POST',
    headers: { ...server.headers, 'Idempotency-Key': 'readonly-answer' },
    body: JSON.stringify({
      expectedVersion: interaction.revision,
      answers: metadata.recovery.clean.answer,
    }),
  });
  assert.equal(answerAttempt.status, 404);
  assert.equal(((await answerAttempt.json()) as { code?: string }).code, 'INTERACTION_NOT_FOUND');
  assert.equal(service.db.runs().length, 0);
  await service.idle();
  assert.equal(service.db.runs().length, 0);
  const afterAttempt = (await (
    await fetch(server.base + 'projects/' + projectId + '/runs/' + waitingRunId, {
      headers: server.headers,
    })
  ).json()) as { live: boolean; status: string; pending: number };
  assert.equal(afterAttempt.live, false);
  assert.equal(afterAttempt.status, 'waiting');
  assert.equal(afterAttempt.pending, 1);
  assert.equal(
    existsSync(join(fixture.project, '.weave', 'runs', waitingRunId + '.json')),
    true,
  );

  // A different project with the same run id cannot find or delete the mirror.
  const otherPath = join(fixture.root, 'other-project');
  mkdirSync(otherPath, { recursive: true });
  const other = service.projects.create({ name: '另一工程', path: otherPath, templateId: 'blank' });
  assert.notEqual(other.id, projectId);
  const otherRuns = await fetch(server.base + 'projects/' + other.id + '/runs', {
    headers: server.headers,
  });
  assert.equal(otherRuns.status, 200);
  assert.deepEqual(await otherRuns.json(), []);
  for (const runId of [completedRunId, waitingRunId]) {
    const view = await fetch(server.base + 'projects/' + other.id + '/runs/' + runId, {
      headers: server.headers,
    });
    assert.equal(view.status, 404);
    assert.equal(((await view.json()) as { code?: string }).code, 'RUN_NOT_FOUND');
  }
  const otherTrace = await fetch(server.base + 'projects/' + other.id + '/runs/' + completedRunId + '/trace', {
    headers: server.headers,
  });
  assert.equal(otherTrace.status, 404);
  const otherDelete = await fetch(server.base + 'projects/' + other.id + '/runs/' + completedRunId, {
    method: 'DELETE',
    headers: server.headers,
  });
  assert.equal(otherDelete.status, 404);
  assert.equal(
    existsSync(join(fixture.project, '.weave', 'runs', completedRunId + '.json')),
    true,
  );
  assert.equal(
    existsSync(join(fixture.project, '.weave', 'runs', waitingRunId + '.json')),
    true,
  );
  assert.equal(service.db.runs().length, 0);
});

// ---------------------------------------------------------------------------
// (d) lost notification: the answer is durable, the continuation is missing
// ---------------------------------------------------------------------------

test('丢通知副本：回答已落库但续跑丢失，恢复只消费一次且再次重启不再执行', async (t) => {
  const h = harness(t);
  const fixture = copyFixture(h, 'lost-notification');
  const lost = metadata.lostNotification;
  const transport = scripted(continuation);
  const first = h.service(openService(fixture, transport));

  first.recover();
  // The lost copy already persisted the answer and the wake event, but never ran the continuation.
  const row = first.db.load(lost.runId);
  assert.ok(row);
  assert.equal(row.status, lost.dbRowStatus);
  assert.equal(first.load(lost.runId).run.status, lost.runStatus);
  const answered = first.load(lost.runId).interactions[lost.interactionId];
  assert.equal(answered.status, lost.interactionStatus);
  assert.equal(answered.revision, lost.answeredRevision);
  const persisted = first.db.events(lost.runId, 0);
  assert.deepEqual(
    persisted.map((event) => [event.seq, event.type]),
    lost.events.map((event) => [event.seq, event.type]),
  );
  assert.equal(countType(persisted, 'interaction.answered'), 1);
  assert.deepEqual(
    persisted
      .filter((event) => event.seq > baselineHighWater)
      .map((event) => [event.seq, event.type]),
    lost.eventsAfterAnswer.map((event) => [event.seq, event.type]),
  );
  assert.equal(first.db.runs().length, 2);
  assert.equal(transport.requests.length, 0);

  await first.idle();

  // Recovery consumes the durable answer once and finishes the run.
  const after = first.snapshot(lost.runId);
  assert.equal(after.status, 'completed', after.reason);
  assert.equal(after.output?.text, metadata.recovery.lost.expectedOutput.text);
  const consumed = after.interactions.find((item) => item.id === lost.interactionId);
  assert.equal(consumed?.status, 'Consumed');
  assert.equal(consumed?.revision, lost.answeredRevision + 1);
  assert.equal(transport.requests.length, 1);
  assert.ok(JSON.stringify(transport.requests[0]).includes('继续执行'), 'durable answer was not delivered');
  const events = first.db.events(lost.runId, 0);
  assert.ok(contiguous(events));
  assert.equal(events.length, after.lastEventSeq);
  assert.equal(countType(events, 'interaction.answered'), 1);
  assert.equal(countType(events, 'node.ready'), countType(persisted, 'node.ready'));

  // The completed run in the same fixture was not redispatched.
  assert.equal(first.snapshot(completedRunId).version, metadata.completedRun.version);
  assert.equal(first.snapshot(completedRunId).lastEventSeq, metadata.completedRun.lastEventSeq);
  assert.deepEqual(
    first.db.events(completedRunId, 0).map((event) => [event.seq, event.type]),
    metadata.completedRun.events.map((event) => [event.seq, event.type]),
  );

  // A later process sees a terminal run and must not consume the answer or call the model again.
  const finalVersion = after.version;
  const finalSeq = after.lastEventSeq;
  const finalRevision = consumed!.revision;
  await first.close();
  const idleTransport = scripted();
  const second = h.service(openService(fixture, idleTransport));
  second.recover();
  await second.idle();
  const restarted = second.snapshot(lost.runId);
  assert.equal(restarted.status, 'completed');
  assert.equal(restarted.version, finalVersion);
  assert.equal(restarted.lastEventSeq, finalSeq);
  const restartedInteraction = restarted.interactions.find((item) => item.id === lost.interactionId);
  assert.equal(restartedInteraction?.status, 'Consumed');
  assert.equal(restartedInteraction?.revision, finalRevision);
  assert.equal(second.db.events(lost.runId, 0).length, finalSeq);
  assert.equal(idleTransport.requests.length, 0);
  assert.equal(second.snapshot(completedRunId).version, metadata.completedRun.version);
  assert.equal(second.projects.runs(projectId).length, 2);
});

// ---------------------------------------------------------------------------
// fixture metadata sanity
// ---------------------------------------------------------------------------

test('基线样本元数据自洽：基线提交、占位根与运行/命令/待办标识一致', () => {
  assert.equal(metadata.format, 'weave.baseline-fixture/1');
  assert.equal(metadata.baselineCommit, 'e59dfbbf5944a9f6ee9a1b4b97fba1eee63d6345');
  assert.equal(metadata.root, FIXTURE_ROOT);
  assert.equal(metadata.completedRun.status, 'completed');
  assert.equal(metadata.waitingRun.status, 'waiting');
  assert.equal(metadata.waitingRun.workspaceId, projectId);
  assert.equal(metadata.completedRun.workspaceId, projectId);
  assert.equal(metadata.commandReceipt.target, projectId);
  assert.equal(metadata.commandReceipt.command, 'POST runs');
  assert.equal(metadata.commandReceipt.reply.runId, completedRunId);
  assert.equal(metadata.lostNotification.runId, waitingRunId);
  assert.equal(metadata.lostNotification.interactionId, interaction.id);
  assert.equal(metadata.waitingRun.pending, 1);
  assert.equal(metadata.completedRun.pending, 0);
  assert.equal(metadata.completedRun.lastEventSeq, metadata.completedRun.events.at(-1)?.seq);
  assert.equal(metadata.waitingRun.lastEventSeq, metadata.waitingRun.events.at(-1)?.seq);
  assert.equal(metadata.lostNotification.events.at(-1)?.seq, metadata.lostNotification.answerLastEventSeq);
  // Frozen artifacts contain only the placeholder root, never a generation-time temp path.
  const frozenMetadata = readFileSync(join(FIXTURE_DIR, 'metadata.json'), 'utf8');
  assert.ok(frozenMetadata.includes(FIXTURE_ROOT));
  for (const kind of ['clean', 'lost-notification'] as const) {
    const root = join(FIXTURE_DIR, kind);
    for (const file of ['stateDir/recent.json', 'project/.weave/runs/' + completedRunId + '.json']) {
      const text = readFileSync(join(root, file), 'utf8');
      assert.ok(text.includes(FIXTURE_ROOT), file + ' lost the placeholder root');
      assert.equal(text.includes('weave-baseline-stage'), false, file + ' leaked the generation path');
    }
    const db = readFileSync(join(root, 'state.db'));
    assert.equal(db.includes('weave-baseline-stage'), false, 'state.db leaked the generation path');
  }
  // Relocation is a pure prefix substitution and leaves the placeholder text unchanged otherwise.
  assert.equal(relocateText(FIXTURE_ROOT + '/project', FIXTURE_ROOT, '/tmp/elsewhere'), '/tmp/elsewhere/project');
  assert.equal(relocateText('no path here', FIXTURE_ROOT, '/tmp/elsewhere'), 'no path here');
});

test('一次回答的第二次镜像写入失败时，前一次摘要与快照仍属于同一检查点', async (t) => {
  const h = harness(t);
  const transport = scripted(continuation);
  const service = h.service(openService(copyFixture(h, 'clean'), transport));
  service.recover();
  const write = service.projects.writeRun.bind(service.projects);
  let writes = 0;
  service.projects.writeRun = (...args) => {
    if (++writes === 2) throw Error('MIRROR_WRITE_FAILED');
    write(...args);
  };
  service.answer(interaction.id, interaction.revision, metadata.recovery.clean.answer);
  const file = service.projects.readRun(projectId, waitingRunId)!;
  const snapshot = file.snapshot as { version: number; seq: number; updatedAt: string };
  await service.idle();
  assert.equal(service.snapshot(waitingRunId).status, 'completed');
  assert.equal(file.summary.version, metadata.waitingRun.version + 1);
  assert.equal(snapshot.version, file.summary.version);
  assert.equal(snapshot.seq, file.summary.lastEventSeq);
  assert.equal(snapshot.updatedAt, file.updatedAt);
});

test('事件监听异常不影响正式回答、其他订阅、镜像与续跑', async (t) => {
  const h = harness(t);
  const transport = scripted(continuation);
  const service = h.service(openService(copyFixture(h, 'clean'), transport));
  service.recover();
  let closed = 0;
  const received: number[] = [];
  service.events.listen(waitingRunId, () => { throw Error('SEND_FAILED'); }, () => closed++);
  service.events.listen(waitingRunId, (event) => {
    if ('seq' in event) received.push(event.seq);
  }, () => {});
  service.answer(interaction.id, interaction.revision, metadata.recovery.clean.answer);
  await service.idle();
  const result = service.snapshot(waitingRunId);
  assert.equal(result.status, 'completed');
  assert.equal(transport.requests.length, 1);
  assert.equal(closed, 1);
  assert.deepEqual(received, service.db.events(waitingRunId, baselineHighWater).map((e) => e.seq));
  assert.equal(service.projects.readRun(projectId, waitingRunId)?.summary.version, result.version);
});
