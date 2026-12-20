import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { startServer, type ServerHandle } from '@weave/server/factory';
import { DEFAULT_MAX_OUTPUT, DEFAULT_MODEL_WINDOW } from '@weave/llm-api';
import {
  HostLifecycle,
  IDENTIFIER_PATTERN,
  PROTOCOL_VERSION,
  parseMainToHost,
  type FatalMessage,
  type HostLimits,
  type HostPaths,
  type HostStage,
  type InitMessage,
  type NoticeMessage,
  type PreparedMessage,
  type QuitSummary,
  type ReadyMessage,
  type StoppedMessage,
} from '../shared/control';
import { createDiagnosticId, createLogger, type Logger } from '../shared/log';
import {
  HOST_HTTP_TIMEOUT_MS,
  openHostSession,
  readRecoveryPending,
} from '../shared/host-http';

const DEFAULT_LIMITS: Required<HostLimits> = { active: 4, nodes: 8, models: 4 };
const UNKNOWN_QUIT_SUMMARY: QuitSummary = {
  activeRuns: null,
  pausedRuns: null,
  pendingApprovals: null,
  pendingInteractions: null,
  backgroundProcesses: null,
  projects: null,
  runs: null,
  revision: 0,
};

type NoticeIntent = {
  projectId: string;
  projectName?: string;
  runId: string;
  kind: NoticeMessage['kind'];
  eventKey: string;
  interactionId?: string;
  terminalSeq?: number;
  summary: string;
  reasonCode?: string;
  seq: number;
};

type PathCheck =
  | { ok: true }
  | { ok: false; code: string; stage: HostStage };

function readGeneration(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--generation') return argv[index + 1];
  }
  return undefined;
}

function channelOpen(): boolean {
  return typeof process.send === 'function' && process.connected !== false;
}

function sendToParent(message: unknown): boolean {
  if (!channelOpen()) return false;
  try {
    return process.send!(message, () => undefined);
  } catch {
    return false;
  }
}

function flushMessage(message: unknown): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!channelOpen()) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(finish, 500);
    try {
      process.send!(message, () => {
        clearTimeout(timer);
        finish();
      });
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isPrivateDirectory(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isDirectory() && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function readableDirectory(path: string): boolean {
  try {
    accessSync(path, fsConstants.R_OK | fsConstants.X_OK);
    return isDirectory(path);
  } catch {
    return false;
  }
}

function writableDirectory(path: string): boolean {
  try {
    accessSync(path, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
    return isDirectory(path);
  } catch {
    return false;
  }
}

function validatePaths(paths: HostPaths): PathCheck {
  if (!readableDirectory(paths.templates)) {
    return { ok: false, code: 'TEMPLATES_MISSING', stage: 'init' };
  }
  if (
    !readableDirectory(join(paths.templates, 'projects')) ||
    !readableDirectory(join(paths.templates, 'agents'))
  ) {
    return { ok: false, code: 'TEMPLATES_INVALID', stage: 'init' };
  }
  if (!isPrivateDirectory(paths.data)) {
    return { ok: false, code: 'DATA_DIR_PERMISSIONS', stage: 'init' };
  }
  if (!isPrivateDirectory(paths.state)) {
    return { ok: false, code: 'STATE_DIR_PERMISSIONS', stage: 'init' };
  }
  if (!isPrivateDirectory(paths.config) || !isPrivateDirectory(paths.cache)) {
    return { ok: false, code: 'DIRECTORY_PERMISSIONS', stage: 'init' };
  }
  if (!writableDirectory(paths.data)) {
    return { ok: false, code: 'DATA_DIR_UNWRITABLE', stage: 'recover' };
  }
  if (!writableDirectory(paths.state)) {
    return { ok: false, code: 'STATE_DIR_UNWRITABLE', stage: 'recover' };
  }
  if (existsSync(paths.logs)) {
    if (!isDirectory(paths.logs)) {
      return { ok: false, code: 'LOG_DIR_INVALID', stage: 'init' };
    }
    if (!isPrivateDirectory(paths.logs)) {
      return { ok: false, code: 'LOG_DIR_PERMISSIONS', stage: 'init' };
    }
  } else {
    try {
      mkdirSync(paths.logs, { recursive: false, mode: 0o700 });
    } catch {
      return { ok: false, code: 'LOG_DIR_UNAVAILABLE', stage: 'init' };
    }
  }
  if (!writableDirectory(dirname(paths.database))) {
    return { ok: false, code: 'DATABASE_DIR_UNWRITABLE', stage: 'recover' };
  }
  if (existsSync(paths.database)) {
    if (!isFile(paths.database)) {
      return { ok: false, code: 'DATABASE_INVALID', stage: 'recover' };
    }
    try {
      accessSync(paths.database, fsConstants.R_OK | fsConstants.W_OK);
    } catch {
      return { ok: false, code: 'DATABASE_UNWRITABLE', stage: 'recover' };
    }
  }
  return { ok: true };
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : '';
}

function classifyStartupError(error: unknown): { code: string; stage: HostStage } {
  const message = error instanceof Error ? error.message : '';
  const code = errorCodeOf(error);
  if (message.includes('INCOMPATIBLE_DATABASE')) {
    return { code: 'DATABASE_INCOMPATIBLE', stage: 'recover' };
  }
  if (code === 'EADDRINUSE' || code === 'EADDRNOTAVAIL') {
    return { code: 'LISTEN_FAILED', stage: 'listen' };
  }
  if (
    message.includes('SQLITE') ||
    code === 'EACCES' ||
    code === 'EROFS' ||
    code === 'ENOENT'
  ) {
    return { code: 'DATABASE_UNAVAILABLE', stage: 'recover' };
  }
  if (/template/i.test(message)) {
    return { code: 'TEMPLATES_INVALID', stage: 'init' };
  }
  return { code: 'HOST_START_FAILED', stage: 'init' };
}

const generation = readGeneration(process.argv.slice(2));
if (!generation || !IDENTIFIER_PATTERN.test(generation)) {
  process.stderr.write(
    `[weave-host] stage=spawn code=INVALID_GENERATION diagnostic=${createDiagnosticId()}\n`,
  );
  process.exit(2);
}
if (typeof process.send !== 'function') {
  process.stderr.write(
    `[weave-host] stage=spawn code=HOST_CHANNEL_UNAVAILABLE diagnostic=${createDiagnosticId()}\n`,
  );
  process.exit(2);
}

const lifecycle = new HostLifecycle('starting');
const startedAt = Date.now();
let initialized = false;
let initReceived = false;
let stopping = false;
let shutdownPromise: Promise<void> | undefined;
let server: ServerHandle | undefined;
let logger: Logger | undefined;
let prepared: PreparedMessage | undefined;

function logEvent(
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR',
  event: string,
  fields: Record<string, string | number | boolean | null | undefined> = {},
): void {
  try {
    logger?.log(level, event, { generation, ...fields });
  } catch {
    // 日志写入失败不影响 Host 的握手和关闭。
  }
}

function writeFatalStderr(stage: HostStage, code: string, diagnosticId: string): void {
  process.stderr.write(`[weave-host] stage=${stage} code=${code} diagnostic=${diagnosticId}\n`);
}

function sendNotice(notice: NoticeIntent): void {
  if (stopping || lifecycle.state === 'stopping' || lifecycle.state === 'stopped') return;
  const message: NoticeMessage = {
    type: 'notice',
    protocol: PROTOCOL_VERSION,
    generation: generation!,
    projectId: notice.projectId,
    ...(notice.projectName ? { projectName: notice.projectName } : {}),
    runId: notice.runId,
    kind: notice.kind,
    eventKey: notice.eventKey,
    ...(notice.interactionId ? { interactionId: notice.interactionId } : {}),
    ...(notice.terminalSeq !== undefined ? { terminalSeq: notice.terminalSeq } : {}),
    ...(notice.summary ? { summary: notice.summary } : {}),
    ...(notice.reasonCode ? { reasonCode: notice.reasonCode } : {}),
  };
  logEvent('INFO', 'host.notice', {
    projectId: notice.projectId,
    runId: notice.runId,
    kind: notice.kind,
    seq: notice.seq,
  });
  sendToParent(message);
}

function readQuitSummary(): { known: boolean; summary: QuitSummary } {
  if (!server) return { known: false, summary: UNKNOWN_QUIT_SUMMARY };
  let summary: QuitSummary;
  try {
    summary = server.quitSummary();
  } catch {
    logEvent('ERROR', 'host.quitSummary.failed', {});
    return { known: false, summary: UNKNOWN_QUIT_SUMMARY };
  }
  const known =
    summary.activeRuns !== null &&
    summary.pausedRuns !== null &&
    summary.pendingApprovals !== null &&
    summary.pendingInteractions !== null &&
    summary.backgroundProcesses !== null &&
    summary.projects !== null &&
    summary.runs !== null;
  return known
    ? { known: true, summary }
    : { known: false, summary: UNKNOWN_QUIT_SUMMARY };
}

async function reportFatal(
  code: string,
  stage: HostStage,
  message?: string,
): Promise<void> {
  const diagnosticId = createDiagnosticId();
  const fatal: FatalMessage = {
    type: 'fatal',
    protocol: PROTOCOL_VERSION,
    generation: generation!,
    stage,
    code,
    diagnosticId,
    ...(message ? { message: message.slice(0, 500) } : {}),
  };
  logEvent('ERROR', 'host.fatal', { code, stage, diagnosticId });
  writeFatalStderr(stage, code, diagnosticId);
  await flushMessage(fatal);
}

function shutdown(exitCode: number, final?: unknown): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  stopping = true;
  shutdownPromise = (async () => {
    const handle = server;
    server = undefined;
    if (handle) {
      try {
        await handle.close();
      } catch {
        logEvent('WARN', 'host.close.failed', {});
      }
    }
    if (
      final !== null &&
      typeof final === 'object' &&
      (final as { type?: unknown }).type === 'stopped'
    ) {
      logEvent('INFO', 'host.stopped', {
        requestId: (final as StoppedMessage).requestId,
      });
    }
    if (final !== undefined) await flushMessage(final);
    process.exit(exitCode);
  })();
  return shutdownPromise;
}

async function failAndExit(code: string, stage: HostStage): Promise<void> {
  await reportFatal(code, stage);
  await shutdown(1);
}

async function initialize(message: InitMessage): Promise<void> {
  const paths = message.paths;
  const check = validatePaths(paths);
  if (!check.ok) {
    logEvent('ERROR', 'host.paths.invalid', { code: check.code, stage: check.stage });
    await failAndExit(check.code, check.stage);
    return;
  }
  try {
    logger = createLogger({
      directory: paths.logs,
      name: 'host',
      knownSecrets: [message.credential],
    });
  } catch {
    logger = undefined;
  }
  logEvent('INFO', 'host.init.accepted', {
    stage: 'init',
    active: message.limits?.active ?? DEFAULT_LIMITS.active,
    nodes: message.limits?.nodes ?? DEFAULT_LIMITS.nodes,
    models: message.limits?.models ?? DEFAULT_LIMITS.models,
  });
  const limits = message.limits ?? DEFAULT_LIMITS;
  try {
    logEvent('INFO', 'host.start.begin', { stage: 'init' });
    const handle = await startServer({
      templates: paths.templates,
      database: paths.database,
      stateDir: paths.data,
      worktrees: paths.worktrees,
      defaults: {
        provider: {
          name: 'DeepSeek',
          vendor: 'deepseek',
          baseURL: 'https://api.deepseek.com',
          protocol: 'chat',
        },
        model: {
          name: '默认模型',
          providerId: 'default',
          id: 'deepseek-flash',
          window: DEFAULT_MODEL_WINDOW,
          maxOutput: DEFAULT_MAX_OUTPUT,
          tools: true,
        },
      },
      log: (event, fields) => logEvent('INFO', event, fields),
      limits: {
        active: limits.active,
        nodes: limits.nodes,
        models: limits.models,
      },
      listen: { host: '127.0.0.1', port: 0 },
      auth: 'bridge',
      credential: message.credential,
      onNotice: (notice) => sendNotice(notice),
    });
    if (stopping) {
      await handle.close().catch(() => undefined);
      return;
    }
    server = handle;
    let pendingProjects: number | null = null;
    try {
      const session = await openHostSession(handle.address, message.credential, {
        timeoutMs: HOST_HTTP_TIMEOUT_MS,
      });
      pendingProjects = await readRecoveryPending(handle.address, message.credential, session, {
        timeoutMs: HOST_HTTP_TIMEOUT_MS,
      });
    } catch {
      logEvent('WARN', 'host.recovery.unavailable', {});
    }
    if (stopping) return;
    const url = new URL(handle.address);
    const port = Number(url.port);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
      await failAndExit('INVALID_LISTEN_ADDRESS', 'listen');
      return;
    }
    lifecycle.transition('ready');
    initialized = true;
    const ready: ReadyMessage = {
      type: 'ready',
      protocol: PROTOCOL_VERSION,
      generation: generation!,
      requestId: message.requestId,
      pid: process.pid,
      address: handle.address,
      port,
      recovery: { pendingProjects },
    };
    logEvent('INFO', 'host.ready', {
      stage: 'listen',
      port,
      pendingProjects,
      durationMs: Date.now() - startedAt,
    });
    if (!sendToParent(ready)) {
      logEvent('WARN', 'host.ready.channel_closed', {});
      await shutdown(0);
    }
  } catch (error) {
    const classified = classifyStartupError(error);
    logEvent('ERROR', 'host.start.failed', {
      code: classified.code,
      stage: classified.stage,
      errorCode: errorCodeOf(error),
    });
    await failAndExit(classified.code, classified.stage);
  }
}

function rejectInvalidState(): void {
  void failAndExit('INVALID_STATE', 'stop');
}

async function onPrepareStop(requestId: string): Promise<void> {
  if (lifecycle.state === 'preparing' && prepared && server) {
    try {
      const again = await server.prepareStop();
      prepared = { ...prepared, requestId, token: again.token, summary: again.summary };
      sendToParent(prepared);
      return;
    } catch {
      rejectInvalidState();
      return;
    }
  }
  if (lifecycle.state !== 'ready' || !server) {
    rejectInvalidState();
    return;
  }
  try {
    const result = await server.prepareStop();
    if (lifecycle.state !== 'ready' || !server) {
      rejectInvalidState();
      return;
    }
    lifecycle.transition('preparing');
    prepared = {
      type: 'prepared',
      protocol: PROTOCOL_VERSION,
      generation: generation!,
      requestId,
      token: result.token,
      summary: result.summary,
    };
    sendToParent(prepared);
    logEvent('INFO', 'host.prepareStop', {
      requestId,
      known: result.summary.activeRuns !== null,
    });
  } catch (error) {
    logEvent('ERROR', 'host.prepareStop.failed', { errorCode: errorCodeOf(error) });
    await failAndExit('HOST_PREPARE_FAILED', 'stop');
  }
}

function onResume(requestId: string): void {
  if (lifecycle.state === 'preparing' && server) {
    try {
      server.resume();
    } catch {
      rejectInvalidState();
      return;
    }
    prepared = undefined;
    lifecycle.transition('ready');
    sendToParent({
      type: 'resumed',
      protocol: PROTOCOL_VERSION,
      generation: generation!,
      requestId,
    });
    logEvent('INFO', 'host.resumed', { requestId });
    return;
  }
  if (lifecycle.state === 'ready') {
    sendToParent({
      type: 'resumed',
      protocol: PROTOCOL_VERSION,
      generation: generation!,
      requestId,
    });
    return;
  }
  rejectInvalidState();
}

function onInspectQuit(requestId: string): void {
  if (lifecycle.state !== 'ready' && lifecycle.state !== 'preparing') {
    rejectInvalidState();
    return;
  }
  const { known, summary } = readQuitSummary();
  sendToParent({
    type: 'quitSummary',
    protocol: PROTOCOL_VERSION,
    generation: generation!,
    requestId,
    known,
    summary,
  });
}

async function onStop(requestId: string, token: string): Promise<void> {
  if (lifecycle.state !== 'preparing' || !prepared || !server) {
    await reportFatal('INVALID_STATE', 'stop');
    return;
  }
  if (token !== prepared.token) {
    await reportFatal('INVALID_STOP_TOKEN', 'stop');
    return;
  }
  prepared = undefined;
  lifecycle.transition('stopping');
  stopping = true;
  logEvent('INFO', 'host.stop.begin', { requestId });
  const stopped: StoppedMessage = {
    type: 'stopped',
    protocol: PROTOCOL_VERSION,
    generation: generation!,
    requestId,
  };
  try {
    await server.stop(token);
  } catch (error) {
    logEvent('ERROR', 'host.stop.failed', { errorCode: errorCodeOf(error) });
    await reportFatal('HOST_STOP_FAILED', 'stop');
    await shutdown(1);
    return;
  }
  await shutdown(0, stopped);
}

async function handleMessage(raw: unknown): Promise<void> {
  if (stopping) return;
  const parsed = parseMainToHost(raw, { generation: generation! });
  if (!parsed.ok) {
    logEvent('ERROR', 'host.protocol.invalid', {
      code: parsed.code,
      state: lifecycle.state,
    });
    await failAndExit(parsed.code, lifecycle.state === 'starting' ? 'init' : 'runtime');
    return;
  }
  const message = parsed.value;
  if (message.type === 'init') {
    if (initReceived) {
      logEvent('ERROR', 'host.init.duplicate', {});
      await failAndExit('DUPLICATE_INIT', 'init');
      return;
    }
    initReceived = true;
    await initialize(message);
    return;
  }
  if (!initialized) {
    await failAndExit('NOT_INITIALIZED', 'init');
    return;
  }
  switch (message.type) {
    case 'prepareStop':
      await onPrepareStop(message.requestId);
      break;
    case 'resume':
      onResume(message.requestId);
      break;
    case 'inspectQuit':
      onInspectQuit(message.requestId);
      break;
    case 'stop':
      await onStop(message.requestId, message.token);
      break;
  }
}

async function unexpected(error: unknown): Promise<void> {
  if (stopping) return;
  logEvent('ERROR', 'host.internal.error', {
    name: error instanceof Error ? error.name : 'Error',
    errorCode: errorCodeOf(error),
  });
  const stage: HostStage = lifecycle.state === 'starting' ? 'init' : 'runtime';
  await failAndExit('HOST_INTERNAL_ERROR', stage);
}

process.on('message', (raw) => {
  void handleMessage(raw).catch((error) => unexpected(error));
});
process.on('disconnect', () => {
  if (stopping) return;
  logEvent('WARN', 'host.parent.disconnect', {});
  void shutdown(0);
});
process.on('SIGTERM', () => {
  void shutdown(0);
});
process.on('SIGINT', () => {
  void shutdown(0);
});
process.on('uncaughtException', (error) => {
  void unexpected(error);
});
process.on('unhandledRejection', (reason) => {
  void unexpected(reason);
});

sendToParent({
  type: 'hello',
  protocol: PROTOCOL_VERSION,
  generation,
  pid: process.pid,
});
