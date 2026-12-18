/**
 * Generates the frozen P0 baseline sample in this directory from the baseline implementation
 * (commit e59dfbb). The sample is generated once and committed; tests never run this script.
 *
 * Run from the repository root at the baseline commit:
 *   node --import tsx tests/fixtures/baseline/generate.mjs
 *
 * The script is intentionally a plain .mjs file so later TypeScript package splits do not have
 * to keep it compiling. It refuses to overwrite the frozen sample when HEAD moved, unless
 * `--force` is passed.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// Pinned to the baseline commit: createHttp still lives in @weave/core there.
import { Service, createHttp } from '@weave/core';
import { answer, call, scripted, model } from '../model.ts';
import { FIXTURE_ROOT, relocateDatabase, relocateJsonTree } from './relocate.ts';

const BASELINE_COMMIT = 'e59dfbbf5944a9f6ee9a1b4b97fba1eee63d6345';
const fixtureDir = fileURLToPath(new URL('.', import.meta.url));

const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (head !== BASELINE_COMMIT && !process.argv.includes('--force')) {
  console.error(
    `Refusing to regenerate the frozen baseline sample: HEAD is ${head}, expected ${BASELINE_COMMIT}.\n` +
      'The sample must be produced by the baseline implementation. Pass --force only for an intentional new baseline.',
  );
  process.exit(1);
}

const defaults = {
  provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' },
  model: {
    name: 'fixture',
    providerId: 'default',
    id: 'fixture',
    window: model.window,
    maxOutput: model.maxOutput,
  },
};

// ---- graphs -------------------------------------------------------------------------------

const completedGraph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
    {
      id: 'writer',
      type: 'agent',
      config: { template: 'baseline-writer', version: 1 },
    },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [
    { kind: 'data', from: ['in', 'task'], to: ['writer', 'task'] },
    { kind: 'data', from: ['writer', 'text'], to: ['out', 'text'] },
  ],
};

const moduleGraph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
    { id: 'draft', type: 'template', config: { template: '草稿：{{task}}' } },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [
    { kind: 'data', from: ['in', 'task'], to: ['draft', 'task'] },
    { kind: 'data', from: ['draft', 'text'], to: ['out', 'text'] },
  ],
};

const waitingGraph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
    { id: 'mod', type: 'module', config: { name: 'draft', projectModule: true } },
    { id: 'writer', type: 'agent', config: { template: 'reviewer', version: 1 } },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [
    { kind: 'data', from: ['in', 'task'], to: ['mod', 'task'] },
    { kind: 'data', from: ['mod', 'text'], to: ['writer', 'task'] },
    { kind: 'data', from: ['writer', 'text'], to: ['out', 'text'] },
  ],
};

const REVIEWER_V1 = '基线复核角色 v1：整理草稿，必要时向用户确认。';
const REVIEWER_V2 = '基线复核角色 v2：整理草稿，确认后交付。';
const COMPLETED_TASK = '把标题整理成一行';
const WAITING_TASK = '确认后继续';
const RECEIPT_KEY = 'baseline-start-completed-v1';
const ANSWER_TEXT = '继续执行';
const CONTINUATION_TEXT = '已按确认完成';
const WRITTEN_FILE = 'note.txt';
const WRITTEN_CONTENT = '标题整理完成';

// ---- helpers ------------------------------------------------------------------------------

function runMeta(view) {
  return {
    runId: view.id,
    status: view.status,
    title: view.title,
    workflowId: view.workflowId,
    workflowVersion: view.workflowVersion,
    workspaceId: view.workspaceId,
    version: view.version,
    lastEventSeq: view.lastEventSeq,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    pending: view.pending,
  };
}

function eventTypes(db, runId) {
  return db.events(runId, 0).map((event) => ({ seq: event.seq, type: event.type }));
}

function fixtureInventory(target) {
  const root = join(fixtureDir, target);
  const files = [];
  const visit = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) visit(path);
      else files.push({ path: path.slice(root.length + 1), bytes: statSync(path).size });
    }
  };
  visit(root);
  return files;
}

function freeze(stage, target, from) {
  const dir = join(fixtureDir, target);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(join(stage, 'project'), join(dir, 'project'), { recursive: true });
  cpSync(join(stage, 'local'), join(dir, 'stateDir'), { recursive: true });
  cpSync(join(stage, 'state.db'), join(dir, 'state.db'));
  const files = relocateJsonTree(dir, from, FIXTURE_ROOT);
  const cells = relocateDatabase(join(dir, 'state.db'), from, FIXTURE_ROOT);
  for (const suffix of ['-wal', '-shm'])
    if (existsSync(join(dir, 'state.db' + suffix)))
      throw Error('unexpected SQLite side file in fixture: ' + suffix);
  return { files: files.map((file) => file.slice(dir.length + 1)), cells };
}

// ---- generate clean state ----------------------------------------------------------------

const stage = mkdtempSync(join(tmpdir(), 'weave-baseline-stage-'));
const projectPath = join(stage, 'project');
const statePath = join(stage, 'local');
mkdirSync(projectPath, { recursive: true });
let metadata;

try {
  const cleanTransport = scripted(
    answer('操作', call('write_file', { path: WRITTEN_FILE, content: WRITTEN_CONTENT })),
    answer('整理完成', call('finish_task')),
    answer('需要确认', call('ask_user', { questions: [{ type: 'text', question: '请确认是否继续？' }] })),
  );
  const s0 = new Service({
    filename: join(stage, 'state.db'),
    stateDir: statePath,
    defaults,
    client: (requested) => ({ ...cleanTransport.client, model: requested }),
  });
  const server = createHttp(s0).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    // Global resources for the legacy `POST /runs` command (old route, receipt).
    const writerRole = s0.library.publish(
      'agent-templates',
      {
        name: '基线记录员',
        systemPrompt: '基线记录角色：把任务整理成一行记录，并写入 note.txt。',
        tools: ['write_file'],
      },
      'baseline-writer',
    );
    const completedFlow = s0.library.publish(
      'workflows',
      {
        name: '基线整理流程',
        graph: completedGraph,
      },
      'baseline-summary',
    );

    // Project with a two-version role, a project module and project workflows.
    const project = s0.projects.create({ name: '基线恢复工程', path: projectPath, templateId: 'blank' });
    const roleV1 = s0.projects.createAgent(project.id, {
      id: 'reviewer',
      value: { name: '复核角色', systemPrompt: REVIEWER_V1, tools: ['ask_user'] },
      note: '基线 v1',
    });
    const roleV2 = s0.projects.updateAgent(project.id, 'reviewer', {
      value: { name: '复核角色', systemPrompt: REVIEWER_V2, tools: ['ask_user'] },
      expectedVersion: roleV1.version,
      note: '基线 v2',
    });
    const draftModule = s0.projects.createModule(project.id, {
      id: 'draft',
      value: { name: '草稿模块', description: '给任务加上草稿前缀', graph: moduleGraph },
    });
    const confirmFlow = s0.projects.createWorkflow(project.id, {
      id: 'confirm',
      value: { name: '确认流程', graph: waitingGraph },
    });

    // Completed run started through the legacy command boundary, with an idempotency receipt.
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('no server address');
    const base = 'http://127.0.0.1:' + address.port + '/api/v1/';
    const auth = await fetch(base + 'session');
    const headers = {
      Cookie: auth.headers.get('set-cookie').split(';')[0],
      'X-Weave-CSRF': (await auth.json()).csrf,
      'Content-Type': 'application/json',
    };
    const receiptBody = {
      workflowId: completedFlow.id,
      workspaceId: project.id,
      version: completedFlow.version,
      inputs: { task: COMPLETED_TASK },
      title: '基线已完成运行',
    };
    const started = await fetch(base + 'runs', {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': RECEIPT_KEY },
      body: JSON.stringify(receiptBody),
    });
    const receiptReply = await started.json();
    if (started.status !== 200) throw Error('legacy start failed: ' + JSON.stringify(receiptReply));
    const completedRunId = receiptReply.runId;
    await s0.idle();
    const completedView = s0.snapshot(completedRunId);
    if (completedView.status !== 'completed')
      throw Error('completed run did not complete: ' + completedView.status + ' ' + completedView.reason);
    if (readFileSync(join(projectPath, WRITTEN_FILE), 'utf8') !== WRITTEN_CONTENT)
      throw Error('completed run did not write the expected file');

    // Waiting run started through the project route; it pins the historical role version.
    const startedWait = s0.startProject(project.id, {
      workflowId: confirmFlow.id,
      inputs: { task: WAITING_TASK },
      title: '基线等待运行',
    });
    await s0.idle();
    const waitingRunId = startedWait.runId;
    const waitingView = s0.snapshot(waitingRunId);
    if (waitingView.status !== 'waiting')
      throw Error('waiting run is not waiting: ' + waitingView.status + ' ' + waitingView.reason);
    const pending = waitingView.interactions.find((item) => item.status === 'Pending');
    if (!pending) throw Error('waiting run has no pending interaction');
    const question = pending.questions[0];
    if (cleanTransport.requests.length !== 3)
      throw Error('unexpected model request count: ' + cleanTransport.requests.length);

    const cleanCompleted = {
      ...runMeta(completedView),
      startInputs: receiptBody.inputs,
      output: completedView.output,
      writtenFile: { path: WRITTEN_FILE, content: WRITTEN_CONTENT },
      operations: completedView.operations.map((op) => ({
        id: op.id,
        kind: op.kind,
        status: op.status,
        version: op.version,
      })),
      events: eventTypes(s0.db, completedRunId),
    };
    const cleanWaiting = {
      ...runMeta(waitingView),
      startInputs: { task: WAITING_TASK },
      pinnedRole: { id: 'reviewer', version: 1 },
      interaction: {
        id: pending.id,
        kind: pending.kind,
        title: pending.title,
        status: pending.status,
        revision: pending.revision,
        question: {
          id: question.id,
          type: question.type,
          question: question.question,
        },
      },
      events: eventTypes(s0.db, waitingRunId),
    };

    // Normal shutdown, then freeze the clean copy.
    server.closeAllConnections();
    await new Promise((done) => server.close(() => done()));
    await s0.close();

    const cleanFrozen = freeze(stage, 'clean', stage);

    // ---- lost-notification copy ---------------------------------------------------------
    // Recover the same clean state, commit one formal answer, then stop before the schedule
    // notification runs. The answer is durable; the continuation has not happened.
    const lostTransport = scripted(answer(CONTINUATION_TEXT, call('finish_task')));
    const s1 = new Service({
      filename: join(stage, 'state.db'),
      stateDir: statePath,
      client: (requested) => ({ ...lostTransport.client, model: requested }),
    });
    s1.recover();
    const beforeAnswer = s1.snapshot(waitingRunId);
    if (beforeAnswer.status !== 'waiting' || beforeAnswer.interactions[0].revision !== pending.revision)
      throw Error('lost-notification copy did not recover the clean waiting state');
    const answers = { [question.id]: { text: ANSWER_TEXT } };
    s1.answer(pending.id, pending.revision, answers);
    const lostView = s1.snapshot(waitingRunId);
    const lostInteraction = lostView.interactions.find((item) => item.id === pending.id);
    if (!lostInteraction || lostInteraction.status !== 'Answered')
      throw Error('answer was not committed before shutdown');
    if (lostView.status !== 'running')
      throw Error('lost-notification run should be running, got ' + lostView.status);
    const lostRow = s1.db.load(waitingRunId);
    if (!lostRow) throw Error('lost-notification row missing');
    const lostEvents = eventTypes(s1.db, waitingRunId);
    const closing = s1.close();
    await closing;
    if (lostTransport.requests.length !== 0)
      throw Error('lost-notification continuation unexpectedly called the model');

    const lostFrozen = freeze(stage, 'lost-notification', stage);

    metadata = {
      format: 'weave.baseline-fixture/1',
      baselineCommit: BASELINE_COMMIT,
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      root: FIXTURE_ROOT,
      project: {
        id: project.id,
        name: project.name,
        templateId: 'blank',
        path: FIXTURE_ROOT + '/project',
        workflows: [
          { id: 'main', version: 1 },
          { id: confirmFlow.id, version: confirmFlow.version },
        ],
        agents: [
          { id: 'reviewer', versions: [roleV1.version, roleV2.version], pinnedVersion: 1 },
        ],
        modules: [{ id: draftModule.id, version: draftModule.version }],
        files: [WRITTEN_FILE],
      },
      global: {
        agents: [{ id: writerRole.id, version: writerRole.version }],
        workflows: [{ id: completedFlow.id, version: completedFlow.version }],
      },
      completedRun: cleanCompleted,
      waitingRun: cleanWaiting,
      commandReceipt: {
        subject: 'local',
        command: 'POST runs',
        target: project.id,
        key: RECEIPT_KEY,
        body: receiptBody,
        reply: receiptReply,
      },
      lostNotification: {
        runId: waitingRunId,
        interactionId: pending.id,
        questionId: question.id,
        answer: answers,
        answeredRevision: lostInteraction.revision,
        answerVersion: lostView.version,
        answerLastEventSeq: lostView.lastEventSeq,
        dbRowStatus: lostRow.status,
        runStatus: lostRow.snapshot.run.status,
        interactionStatus: lostInteraction.status,
        events: lostEvents,
        eventsAfterAnswer: lostEvents.filter((event) => event.seq > cleanWaiting.lastEventSeq),
      },
      recovery: {
        clean: {
          answer: answers,
          continuationModelReply: { text: CONTINUATION_TEXT, finish: true },
          expectedOutput: { text: CONTINUATION_TEXT },
          rolePrompt: { version: 1, marker: REVIEWER_V1, newerMarker: REVIEWER_V2 },
        },
        lost: {
          continuationModelReply: { text: CONTINUATION_TEXT, finish: true },
          expectedOutput: { text: CONTINUATION_TEXT },
        },
      },
      frozen: {
        clean: cleanFrozen,
        lostNotification: lostFrozen,
      },
    };
    metadata.inventory = {
      clean: fixtureInventory('clean'),
      lostNotification: fixtureInventory('lost-notification'),
    };
    writeFileSync(join(fixtureDir, 'metadata.json'), JSON.stringify(metadata, null, 2) + '\n');

    console.log('baseline fixture frozen');
    console.log('project', project.id);
    console.log('completed run', completedRunId, 'seq', cleanCompleted.lastEventSeq);
    console.log('waiting run', waitingRunId, 'seq', cleanWaiting.lastEventSeq, 'interaction', pending.id, 'revision', pending.revision);
    console.log('receipt key', RECEIPT_KEY);
    console.log('clean files', metadata.frozen.clean.files.length, 'db cells', metadata.frozen.clean.cells);
    console.log('lost files', metadata.frozen.lostNotification.files.length, 'db cells', metadata.frozen.lostNotification.cells);
    console.log('lost events after answer', JSON.stringify(metadata.lostNotification.eventsAfterAnswer));
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      server.close();
    }
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
