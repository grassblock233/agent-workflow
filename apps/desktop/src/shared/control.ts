import { isAbsolute } from 'node:path';

/** Host 与主进程之间的私有控制协议版本。变更消息形状时递增。 */
export const PROTOCOL_VERSION = 1;
export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_STOP_TIMEOUT_MS = 15_000;

export const IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;
export const SECRET_PATTERN = /^[0-9a-f]{64}$/;
export const DIAGNOSTIC_PATTERN = /^[A-Za-z0-9-]{4,64}$/;
export const ADDRESS_PATTERN = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
export const PATH_KEYS = [
  'config',
  'data',
  'state',
  'cache',
  'logs',
  'worktrees',
  'templates',
  'database',
] as const;

export const HOST_STAGES = [
  'spawn',
  'hello',
  'init',
  'recover',
  'listen',
  'runtime',
  'stop',
] as const;
export type HostStage = (typeof HOST_STAGES)[number];
export type StartupStage = HostStage | 'config' | 'paths';

export type HostLimits = { active?: number; nodes?: number; models?: number };
export type HostPaths = { [K in (typeof PATH_KEYS)[number]]: string };
export type RecoverySummary = { pendingProjects: number | null };
export type QuitSummary = {
  activeRuns: number | null;
  pendingInteractions: number | null;
  pendingBackground: number | null;
  revision: number;
};

export type HelloMessage = {
  type: 'hello';
  protocol: number;
  generation: string;
  pid: number;
};
export type ReadyMessage = {
  type: 'ready';
  protocol: number;
  generation: string;
  requestId: string;
  pid: number;
  address: string;
  port: number;
  recovery: RecoverySummary;
};
export type FatalMessage = {
  type: 'fatal';
  protocol: number;
  generation: string;
  stage: HostStage;
  code: string;
  diagnosticId: string;
  message?: string;
};
export type NoticeMessage = {
  type: 'notice';
  protocol: number;
  generation: string;
  projectId: string;
  runId: string;
  kind: string;
  eventKey: string;
  interactionId?: string;
};
export type PreparedMessage = {
  type: 'prepared';
  protocol: number;
  generation: string;
  requestId: string;
  token: string;
  summary: QuitSummary;
};
export type ResumedMessage = {
  type: 'resumed';
  protocol: number;
  generation: string;
  requestId: string;
};
export type StoppedMessage = {
  type: 'stopped';
  protocol: number;
  generation: string;
  requestId: string;
  code?: string;
};
export type QuitSummaryMessage = {
  type: 'quitSummary';
  protocol: number;
  generation: string;
  requestId: string;
  known: boolean;
  summary: QuitSummary;
};

export type HostToMainMessage =
  | HelloMessage
  | ReadyMessage
  | FatalMessage
  | NoticeMessage
  | PreparedMessage
  | ResumedMessage
  | StoppedMessage
  | QuitSummaryMessage;

export type InitMessage = {
  type: 'init';
  protocol: number;
  generation: string;
  requestId: string;
  paths: HostPaths;
  credential: string;
  limits?: HostLimits;
};
export type PrepareStopMessage = {
  type: 'prepareStop';
  protocol: number;
  generation: string;
  requestId: string;
};
export type ResumeMessage = {
  type: 'resume';
  protocol: number;
  generation: string;
  requestId: string;
};
export type StopMessage = {
  type: 'stop';
  protocol: number;
  generation: string;
  requestId: string;
  token: string;
};
export type InspectQuitMessage = {
  type: 'inspectQuit';
  protocol: number;
  generation: string;
  requestId: string;
};

export type MainToHostMessage =
  | InitMessage
  | PrepareStopMessage
  | ResumeMessage
  | StopMessage
  | InspectQuitMessage;

export type ParseFailure = { ok: false; code: string };
export type ParseSuccess<T> = { ok: true; value: T };
export type ParseResult<T> = ParseSuccess<T> | ParseFailure;

const success = <T>(value: T): ParseSuccess<T> => ({ ok: true, value });
const failure = (code: string): ParseFailure => ({ ok: false, code });

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown, min: number, max: number, pattern?: RegExp): string | null {
  if (typeof value !== 'string' || value.length < min || value.length > max) return null;
  if (pattern && !pattern.test(value)) return null;
  return value;
}

function identifier(value: unknown): string | null {
  return text(value, 1, 128, IDENTIFIER_PATTERN);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function nullableCount(value: unknown): { ok: true; value: number | null } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  if (nonNegativeInteger(value)) return { ok: true, value };
  return { ok: false };
}

function parsePaths(value: unknown): ParseResult<HostPaths> {
  const raw = recordOf(value);
  if (!raw) return failure('INVALID_PATHS');
  const paths = {} as HostPaths;
  for (const key of PATH_KEYS) {
    const entry = raw[key];
    if (
      typeof entry !== 'string' ||
      entry.length < 1 ||
      entry.length > 4096 ||
      entry.includes('\0') ||
      !isAbsolute(entry)
    )
      return failure('INVALID_PATHS');
    paths[key] = entry;
  }
  return success(paths);
}

function parseLimits(value: unknown): ParseResult<HostLimits | undefined> {
  if (value === undefined) return success(undefined);
  const raw = recordOf(value);
  if (!raw) return failure('INVALID_LIMITS');
  const limits: HostLimits = {};
  for (const key of ['active', 'nodes', 'models'] as const) {
    const entry = raw[key];
    if (entry === undefined) continue;
    if (!positiveInteger(entry) || entry > 1024) return failure('INVALID_LIMITS');
    limits[key] = entry;
  }
  return success(limits);
}

function parseRecovery(value: unknown): ParseResult<RecoverySummary> {
  const raw = recordOf(value);
  if (!raw) return failure('INVALID_SUMMARY');
  const pending = nullableCount(raw.pendingProjects);
  if (!pending.ok) return failure('INVALID_SUMMARY');
  return success({ pendingProjects: pending.value });
}

function parseQuitSummary(value: unknown): ParseResult<QuitSummary> {
  const raw = recordOf(value);
  if (!raw) return failure('INVALID_SUMMARY');
  const activeRuns = nullableCount(raw.activeRuns);
  const pendingInteractions = nullableCount(raw.pendingInteractions);
  const pendingBackground = nullableCount(raw.pendingBackground);
  if (
    !activeRuns.ok ||
    !pendingInteractions.ok ||
    !pendingBackground.ok ||
    !nonNegativeInteger(raw.revision)
  )
    return failure('INVALID_SUMMARY');
  return success({
    activeRuns: activeRuns.value,
    pendingInteractions: pendingInteractions.value,
    pendingBackground: pendingBackground.value,
    revision: raw.revision,
  });
}

function envelope(
  raw: Record<string, unknown>,
  generation: string,
): ParseResult<{ protocol: number; generation: string }> {
  if (raw.protocol !== PROTOCOL_VERSION) return failure('PROTOCOL_VERSION_MISMATCH');
  if (raw.generation !== generation) return failure('GENERATION_MISMATCH');
  return success({ protocol: PROTOCOL_VERSION, generation });
}

function requestIdMatches(
  value: unknown,
  expected: string | undefined,
): ParseResult<string> {
  const id = identifier(value);
  if (!id) return failure('INVALID_MESSAGE');
  if (expected !== undefined && id !== expected) return failure('REQUEST_ID_MISMATCH');
  return success(id);
}

function addressFor(port: number, address: unknown): ParseResult<{ address: string; port: number }> {
  if (!positiveInteger(port) || port > 65535) return failure('INVALID_ADDRESS');
  if (typeof address !== 'string') return failure('INVALID_ADDRESS');
  const match = ADDRESS_PATTERN.exec(address);
  if (!match || Number(match[1]) !== port) return failure('INVALID_ADDRESS');
  return success({ address, port });
}

export type HostParseExpected = {
  generation: string;
  pid?: number;
  requestId?: string;
};

export function parseHostToMain(
  raw: unknown,
  expected: HostParseExpected,
): ParseResult<HostToMainMessage> {
  const obj = recordOf(raw);
  if (!obj) return failure('INVALID_MESSAGE');
  const type = obj.type;
  if (typeof type !== 'string') return failure('INVALID_MESSAGE');
  const env = envelope(obj, expected.generation);
  if (!env.ok) return env;

  switch (type) {
    case 'hello': {
      if (!positiveInteger(obj.pid)) return failure('INVALID_MESSAGE');
      if (expected.pid !== undefined && obj.pid !== expected.pid) return failure('PID_MISMATCH');
      return success({ type: 'hello', protocol: env.value.protocol, generation: env.value.generation, pid: obj.pid });
    }
    case 'ready': {
      const requestId = requestIdMatches(obj.requestId, expected.requestId);
      if (!requestId.ok) return requestId;
      if (!positiveInteger(obj.pid)) return failure('INVALID_MESSAGE');
      if (expected.pid !== undefined && obj.pid !== expected.pid) return failure('PID_MISMATCH');
      const address = addressFor(obj.port as number, obj.address);
      if (!address.ok) return address;
      const recovery = parseRecovery(obj.recovery);
      if (!recovery.ok) return recovery;
      return success({
        type: 'ready',
        protocol: env.value.protocol,
        generation: env.value.generation,
        requestId: requestId.value,
        pid: obj.pid,
        address: address.value.address,
        port: address.value.port,
        recovery: recovery.value,
      });
    }
    case 'fatal': {
      if (!HOST_STAGES.includes(obj.stage as HostStage)) return failure('INVALID_MESSAGE');
      const code = text(obj.code, 3, 64, CODE_PATTERN);
      const diagnosticId = text(obj.diagnosticId, 4, 64, DIAGNOSTIC_PATTERN);
      if (!code || !diagnosticId) return failure('INVALID_MESSAGE');
      let message: string | undefined;
      if (obj.message !== undefined) {
        const parsed = text(obj.message, 0, 500);
        if (parsed === null) return failure('INVALID_MESSAGE');
        message = parsed;
      }
      return success({
        type: 'fatal',
        protocol: env.value.protocol,
        generation: env.value.generation,
        stage: obj.stage as HostStage,
        code,
        diagnosticId,
        ...(message !== undefined ? { message } : {}),
      });
    }
    case 'notice': {
      const projectId = identifier(obj.projectId);
      const runId = identifier(obj.runId);
      const kind = text(obj.kind, 1, 64, /^[a-z][a-z0-9-]{0,63}$/);
      const eventKey = text(obj.eventKey, 1, 256);
      if (!projectId || !runId || !kind || !eventKey) return failure('INVALID_MESSAGE');
      let interactionId: string | undefined;
      if (obj.interactionId !== undefined) {
        const parsed = identifier(obj.interactionId);
        if (!parsed) return failure('INVALID_MESSAGE');
        interactionId = parsed;
      }
      return success({
        type: 'notice',
        protocol: env.value.protocol,
        generation: env.value.generation,
        projectId,
        runId,
        kind,
        eventKey,
        ...(interactionId ? { interactionId } : {}),
      });
    }
    case 'prepared': {
      const requestId = requestIdMatches(obj.requestId, expected.requestId);
      if (!requestId.ok) return requestId;
      const token = text(obj.token, 64, 64, SECRET_PATTERN);
      if (!token) return failure('INVALID_TOKEN');
      const summary = parseQuitSummary(obj.summary);
      if (!summary.ok) return summary;
      return success({
        type: 'prepared',
        protocol: env.value.protocol,
        generation: env.value.generation,
        requestId: requestId.value,
        token,
        summary: summary.value,
      });
    }
    case 'resumed': {
      const requestId = requestIdMatches(obj.requestId, expected.requestId);
      if (!requestId.ok) return requestId;
      return success({
        type: 'resumed',
        protocol: env.value.protocol,
        generation: env.value.generation,
        requestId: requestId.value,
      });
    }
    case 'stopped': {
      const requestId = requestIdMatches(obj.requestId, expected.requestId);
      if (!requestId.ok) return requestId;
      let code: string | undefined;
      if (obj.code !== undefined) {
        const parsed = text(obj.code, 3, 64, CODE_PATTERN);
        if (!parsed) return failure('INVALID_MESSAGE');
        code = parsed;
      }
      return success({
        type: 'stopped',
        protocol: env.value.protocol,
        generation: env.value.generation,
        requestId: requestId.value,
        ...(code ? { code } : {}),
      });
    }
    case 'quitSummary': {
      const requestId = requestIdMatches(obj.requestId, expected.requestId);
      if (!requestId.ok) return requestId;
      if (typeof obj.known !== 'boolean') return failure('INVALID_MESSAGE');
      const summary = parseQuitSummary(obj.summary);
      if (!summary.ok) return summary;
      return success({
        type: 'quitSummary',
        protocol: env.value.protocol,
        generation: env.value.generation,
        requestId: requestId.value,
        known: obj.known,
        summary: summary.value,
      });
    }
    default:
      return failure('UNKNOWN_MESSAGE');
  }
}

export type MainParseExpected = {
  generation: string;
  requestId?: string;
};

export function parseMainToHost(
  raw: unknown,
  expected: MainParseExpected,
): ParseResult<MainToHostMessage> {
  const obj = recordOf(raw);
  if (!obj) return failure('INVALID_MESSAGE');
  const type = obj.type;
  if (typeof type !== 'string') return failure('INVALID_MESSAGE');
  const env = envelope(obj, expected.generation);
  if (!env.ok) return env;

  switch (type) {
    case 'init': {
      const requestId = requestIdMatches(obj.requestId, expected.requestId);
      if (!requestId.ok) return requestId;
      const paths = parsePaths(obj.paths);
      if (!paths.ok) return paths;
      const credential = text(obj.credential, 64, 64, SECRET_PATTERN);
      if (!credential) return failure('INVALID_CREDENTIAL');
      const limits = parseLimits(obj.limits);
      if (!limits.ok) return limits;
      return success({
        type: 'init',
        protocol: env.value.protocol,
        generation: env.value.generation,
        requestId: requestId.value,
        paths: paths.value,
        credential,
        ...(limits.value ? { limits: limits.value } : {}),
      });
    }
    case 'prepareStop':
    case 'resume':
    case 'inspectQuit': {
      const requestId = requestIdMatches(obj.requestId, expected.requestId);
      if (!requestId.ok) return requestId;
      return success({
        type,
        protocol: env.value.protocol,
        generation: env.value.generation,
        requestId: requestId.value,
      });
    }
    case 'stop': {
      const requestId = requestIdMatches(obj.requestId, expected.requestId);
      if (!requestId.ok) return requestId;
      const token = text(obj.token, 64, 64, SECRET_PATTERN);
      if (!token) return failure('INVALID_TOKEN');
      return success({
        type: 'stop',
        protocol: env.value.protocol,
        generation: env.value.generation,
        requestId: requestId.value,
        token,
      });
    }
    default:
      return failure('UNKNOWN_MESSAGE');
  }
}

export const HOST_LIFECYCLE_TRANSITIONS: Readonly<
  Record<HostLifecycleState, readonly HostLifecycleState[]>
> = {
  starting: ['ready', 'stopping', 'fault'],
  ready: ['preparing', 'stopping', 'fault'],
  preparing: ['ready', 'stopping', 'fault'],
  stopping: ['stopped', 'fault'],
  stopped: [],
  fault: [],
};

/** 启动 → 可用 → 准备退出 → 停止中 → 已停止；启动失败或异常断连为故障。 */
export type HostLifecycleState =
  | 'starting'
  | 'ready'
  | 'preparing'
  | 'stopping'
  | 'stopped'
  | 'fault';

export function canHostTransition(from: HostLifecycleState, to: HostLifecycleState): boolean {
  return HOST_LIFECYCLE_TRANSITIONS[from].includes(to);
}

export class HostLifecycle {
  private current: HostLifecycleState;

  constructor(initial: HostLifecycleState = 'starting') {
    this.current = initial;
  }

  get state(): HostLifecycleState {
    return this.current;
  }

  transition(next: HostLifecycleState): HostLifecycleState {
    if (!canHostTransition(this.current, next)) throw Error('INVALID_HOST_STATE_TRANSITION');
    this.current = next;
    return next;
  }
}
