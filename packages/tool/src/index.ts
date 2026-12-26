import { Ajv } from 'ajv';
import { randomUUID } from 'node:crypto';
import type { Guidance } from '@weave/system-prompt';
import { choose, type Prompt } from './interaction';
export * from './interaction';

export type Call = { id: string; name: string; arguments: unknown; invalid?: string };
export type Policy = 'allow' | 'ask' | 'deny';
export type Finished =
  | { status: 'success'; data: unknown; modelContent: string }
  | { status: 'error'; code: string; details?: unknown; modelContent: string };
export type Wait =
  | { kind: 'interaction'; next: 'authorize' | 'settle'; id: string; prompt: Prompt }
  | { kind: 'childInvocation'; next: 'settle'; id: string }
  | { kind: 'reconciliation'; next: 'settle'; id: string; operation: unknown; failure?: string };
export type Result = Finished | { status: 'waiting'; wait: Wait } | { status: 'cancelled'; reason: string };
export const ok = (data: unknown, modelContent = JSON.stringify(data) ?? 'ok'): Finished => ({
  status: 'success',
  data,
  modelContent,
});
export const fail = (
  code: string,
  details?: unknown,
  modelContent = code + (details ? ' ' + JSON.stringify(details) : ''),
): Finished => ({ status: 'error', code, details, modelContent });
export const ask = (prompt: Prompt, next: 'settle' | 'authorize' = 'settle'): Result => ({
  status: 'waiting',
  wait: { kind: 'interaction', id: randomUUID(), next, prompt },
});
export type ToolContext = {
  callId: string;
  key: string;
  signal: AbortSignal;
  cwd?: string;
  emit?: (event: unknown) => void;
  target?: string;
  permission?: () => boolean;
  afterSave: (release: (uncertain: boolean) => void) => void;
  intent: (operation: unknown) => void;
};
export type Definition = { name: string; parameters: Record<string, unknown>; description: string };
export type ToolDescription = { definition: Definition; guidance?: Guidance };
export type Presenter = {
  version: string;
  measure: (r: Finished) => number;
  render: (r: Finished, chars: number) => string;
};
export type Tool<I = any> = {
  definition: Definition;
  guidance?: Guidance;
  concurrency: 'parallel' | 'exclusive';
  policy?: Policy;
  presenter?: Presenter;
  invalidArguments?: (input: unknown) => Finished | undefined;
  validate?: (input: I) => void;
  preflight?: (input: I) => Promise<string>;
  authorize?: (input: I) => boolean | Promise<boolean>;
  approval?: (target: string) => Prompt;
  execute: (input: I, ctx: ToolContext) => Result | Promise<Result>;
};
export function schema(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}
export function define<I>(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
  execute: Tool<I>['execute'],
  options: Partial<Omit<Tool<I>, 'definition' | 'execute'>> = {},
): Tool<I> {
  return implement({ name, description, parameters }, execute, options);
}
export function implement<I>(
  definition: Definition,
  execute: Tool<I>['execute'],
  options: Partial<Omit<Tool<I>, 'definition' | 'execute'>> = {},
): Tool<I> {
  return { definition, concurrency: 'exclusive', execute, ...options };
}
const ajv = new Ajv({ strict: false, ownProperties: true, allErrors: true });
export class Registry {
  private tools = new Map<string, Tool>();
  private guides = new Map<string, Guidance>();
  constructor(tools: Tool[] = []) {
    for (const t of tools) this.add(t);
  }
  add(tool: Tool) {
    const { name, parameters } = tool.definition;
    if (this.tools.has(name) || !/^[a-zA-Z0-9_-]+$/.test(name)) throw Error('INVALID_TOOL ' + name);
    const guide = tool.guidance;
    const existing = guide && this.guides.get(guide.id);
    if (existing && existing !== guide) throw Error('GUIDANCE_CONFLICT ' + guide.id);
    ajv.compile(parameters);
    if (guide) this.guides.set(guide.id, guide);
    this.tools.set(name, tool);
    return this;
  }
  get(name: string) {
    return this.tools.get(name);
  }
  bind(required: string[], optional: string[] = []) {
    for (const name of required) if (!this.get(name)) throw Error('MISSING_TOOL ' + name);
    return new Registry([...new Set([...required, ...optional])].flatMap((n) => this.get(n) ?? []));
  }
  definitions() {
    return [...this.tools.values()].map((t) => t.definition);
  }
  guidance() {
    return [...this.guides.values()];
  }
}
export type Entry = {
  call: Call;
  target?: string;
  key: string;
  result?: Result;
  intent?: unknown;
  presenter?: string;
  modelContent?: string;
  group: number;
};
export type Batch = { entries: Entry[]; budget: number | null; parallel: number; done: boolean };
export function batch(
  registry: Registry,
  calls: Call[],
  budget: number | null = 100000,
  parallel = 8,
): Batch {
  if (calls.some((c) => !c.id?.trim()) || new Set(calls.map((c) => c.id)).size !== calls.length)
    throw Error('INVALID_CALL_ID');
  if (
    !Number.isSafeInteger(parallel) ||
    parallel < 1 ||
    (budget !== null && (!Number.isSafeInteger(budget) || budget < 0))
  )
    throw Error('INVALID_LIMIT');
  let group = 0,
    previous = false;
  const entries = structuredClone(calls).map((call) => {
    const tool = registry.get(call.name);
    const concurrent = tool?.concurrency === 'parallel';
    if (!previous || !concurrent) group++;
    previous = concurrent;
    return { call, key: randomUUID(), group, presenter: tool?.presenter?.version };
  });
  return { entries, budget, parallel, done: false };
}
export type Settlement = Finished | { approved: boolean };
export type Host = {
  signal?: AbortSignal;
  cwd?: string;
  emit?: (event: unknown) => void;
  paused?: () => boolean;
  policy?: (call: Call) => Policy | undefined;
  beforeIntent?: (operation: unknown) => Finished | undefined;
  settle?: (wait: Wait, entry: Entry) => Settlement | undefined;
  save?: (entry?: Entry) => void;
};
const length = (v: string) => Array.from(v).length;
export function present(b: Batch, registry: Registry) {
  if (b.done) return;
  const rows = b.entries.map((e) => {
    const r = e.result;
    if (!r || r.status === 'waiting' || r.status === 'cancelled') throw Error('UNRESOLVED_CALL');
    const presenter = registry.get(e.call.name)?.presenter;
    if (e.presenter !== presenter?.version) throw Error('PRESENTER_INCOMPATIBLE');
    const preferred = length(r.modelContent);
    const required = presenter?.measure(r) ?? preferred;
    return { e, r, presenter, preferred, required };
  });
  let remaining = Math.max(0, (b.budget ?? Infinity) - rows.reduce((n, row) => n + row.required, 0));
  for (const { e, r, presenter, preferred, required } of rows) {
    const limit = Math.min(preferred, required + remaining);
    const value = presenter && limit < preferred ? presenter.render(r, limit) : r.modelContent;
    const n = length(value);
    if (n > limit || (!value && preferred)) throw Error('INVALID_PRESENTATION');
    e.modelContent = value;
    remaining -= Math.max(0, n - required);
  }
  b.done = true;
}

class StorageFailure extends Error {}
function checkpoint(host: Host, e?: Entry) {
  try {
    host.save?.(e);
  } catch (cause) {
    throw new StorageFailure('CHECKPOINT_FAILED', { cause });
  }
}
async function execute(
  releases: ((uncertain: boolean) => void)[],
  e: Entry,
  registry: Registry,
  host: Host,
  signal: AbortSignal,
): Promise<Result> {
  const { call } = e;
  const tool = registry.get(call.name);
  const previous = e.result?.status === 'waiting' ? e.result.wait : undefined;
  if (e.intent !== undefined && !previous)
    return {
      status: 'waiting',
      wait: { kind: 'reconciliation', id: e.key, next: 'settle', operation: e.intent },
    };
  if (previous?.next === 'settle') {
    const settled = host.settle?.(previous, e);
    if (!settled) return e.result!;
    if ('approved' in settled) throw Error('INVALID_SETTLEMENT');
    return settled;
  }
  if (!tool) return fail('TOOL_UNAVAILABLE');
  const args = structuredClone(call.arguments);
  const check = ajv.compile(tool.definition.parameters);
  if (call.invalid !== undefined || !check(args))
    return (call.invalid === undefined && tool.invalidArguments?.(args)) || fail(
      'INVALID_ARGUMENTS',
      check.errors?.map((x) => x.instancePath + ' ' + x.message),
    );
  try {
    tool.validate?.(args);
  } catch (err) {
    return fail('INVALID_ARGUMENTS', err instanceof Error ? err.message : undefined);
  }
  const policy = () => host.policy?.(call) ?? tool.policy ?? 'allow';
  try {
    if (policy() === 'deny' || tool.policy === 'deny' || (tool.authorize && !(await tool.authorize(args))))
      return fail('FORBIDDEN');
  } catch {
    return fail('FORBIDDEN');
  }
  if (tool.preflight) {
    try {
      const target = await tool.preflight(args);
      if (e.target !== undefined && e.target !== target) return fail('TARGET_CHANGED');
      e.target = target;
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'PREFLIGHT_FAILED');
    }
  }
  if (policy() === 'deny') return fail('FORBIDDEN');
  let approved = false;
  if (previous) {
    const answer = host.settle?.(previous, e);
    if (!answer) return e.result!;
    if (!('approved' in answer) || !answer.approved) return fail('DENIED');
    approved = true;
  } else if (policy() === 'ask')
    return ask(
      (e.target && tool.approval?.(e.target)) || choose('approval', '允许执行 ' + call.name + '？', ['允许', '拒绝'], {
        arguments: args,
        target: e.target,
        cwd: host.cwd,
      }),
      'authorize',
    );
  if (signal.aborted) return { status: 'cancelled', reason: 'CANCELLED' };
  delete e.result;
  let blocked: Finished | undefined;
  try {
    return await tool.execute(args, {
      callId: call.id,
      key: e.key,
      signal,
      cwd: host.cwd,
      emit: host.emit,
      target: e.target,
      permission: () => policy() === 'allow' || (policy() === 'ask' && approved),
      afterSave: (fn) => releases.push(fn),
      intent(operation) {
        if (operation === undefined || e.intent !== undefined) throw Error('INVALID_INTENT');
        blocked = host.beforeIntent?.(operation);
        if (blocked) throw Error('INTENT_BLOCKED');
        e.intent = structuredClone(operation);
        checkpoint(host, e);
      },
    });
  } catch (error) {
    if (error instanceof StorageFailure) throw error;
    if (blocked) return blocked;
    if (e.intent !== undefined)
      return {
        status: 'waiting',
        wait: {
          kind: 'reconciliation', next: 'settle', id: e.key, operation: e.intent,
          // Only persist a diagnostic identifier, never arbitrary provider payloads.
          failure: error instanceof Error && error.message.match(/^[A-Z][A-Z0-9_]{1,63}\b/)?.[0] || 'TOOL_EXCEPTION',
        },
      };
    return fail('TOOL_EXCEPTION');
  }
}
export async function dispatch(b: Batch, registry: Registry, host: Host = {}) {
  if (b.done) return 'completed';
  const signal = host.signal ?? new AbortController().signal;
  const pending = (e: Entry) => !e.result || e.result.status === 'waiting';
  for (const group of new Set(b.entries.map((e) => e.group))) {
    const rows = b.entries.filter((e) => e.group === group && pending(e));
    for (let i = 0; i < rows.length; i += b.parallel) {
      if (signal.aborted) return 'cancelled';
      if (host.paused?.()) return 'paused';
      const slice = rows.slice(i, i + b.parallel);
      const settled = await Promise.allSettled(
        slice.map(async (e) => {
          const releases: ((uncertain: boolean) => void)[] = [];
          let saved = false;
          try {
            e.result = await execute(releases, e, registry, host, signal);
            checkpoint(host, e);
            saved = true;
          } finally {
            for (const fn of releases)
              fn(!saved || (e.result?.status === 'waiting' && e.result.wait.kind === 'reconciliation'));
          }
        }),
      );
      for (const s of settled) if (s.status === 'rejected') throw s.reason;
      if (slice.some((e) => e.result?.status === 'waiting' && e.result.wait.kind === 'reconciliation'))
        break;
    }
    if (signal.aborted || b.entries.some((e) => e.result?.status === 'cancelled')) return 'cancelled';
    if (rows.some(pending)) return 'waiting';
  }
  present(b, registry);
  checkpoint(host);
  return 'completed';
}
