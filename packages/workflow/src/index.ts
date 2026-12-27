import { randomUUID } from 'node:crypto';
import {
  validate,
  source,
  target,
  executionEdges,
  checkValues,
  shape,
  evaluate,
  loopBody,
  binaryOutput,
  publicInputs,
  type Predicate,
  type Graph,
  type FramePolicy,
  type GraphEditOperation,
  type GraphEditRecord,
  type Description,
  type Node,
  type Values,
  type Edge,
} from './graph';
export * from './graph-api';
export * from './text-workflow';

export type NodeStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'expanded'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'superseded'
  | 'cancelled';
export type Attempt = {
  id: string; slotId: string; frameId: string; nodeId: string; round: number;
  number: number; retryOf?: string; executorVersion: string; handlerVersion: number;
  graphRevision: number;
  startedAt?: string; endedAt?: string;
  status: 'queued' | 'running' | 'failed' | 'completed' | 'cancelled';
};
export type NodeFailure = {
  failureId: string; attemptId: string; slotId: string; frameId: string; nodeId: string; round: number;
  occurredAt: string; phase: 'execute' | 'publish'; code: string;
  status: 'pending' | 'retrying' | 'resolved' | 'abandoned'; retriedBy?: string;
};
export type Slot = {
  id: string;
  node: string;
  status: NodeStatus;
  revision: number;
  round: number;
  feedbackUsed?: number;
  input?: Values;
  output?: Values;
  state: Values;
  waits?: string[];
  reason?: string;
  child?: Frame;
  past?: Frame[];
  version?: number;
  feedback?: Values;
  recheck?: number;
  reviewResume?: { action: 'revise'; feedback: string } | { action: 'recheck'; node: string; reason?: string } | { action: 'accept_current'; text: string };
};
export type Frame = {
  id: string;
  graph: Graph;
  input: Values;
  slots: Record<string, Slot>;
  history: Slot[];
  iteration: number;
  feedbackCounts?: Record<string, number>;
  draining?: string[];
  status: 'running' | 'completed' | 'blocked' | 'superseded' | 'cancelled' | 'failed';
  output?: Values;
  reason?: string;
  limit?: number;
  policy?: FramePolicy;
  edits?: GraphEditRecord[];
};
export type Run = {
  id: string;
  revision: number;
  root: Frame;
  status:
    | 'running'
    | 'waiting'
    | 'pausing'
    | 'paused'
    | 'cancelling'
    | 'cancelled'
    | 'completed'
    | 'failed'
    | 'blocked';
  reason?: string;
  /** User intent survives automatic recovery and independent system blockers. */
  manualHold?: boolean;
  pauseReasons?: string[];
  attempts?: Attempt[];
  failures?: NodeFailure[];
  /** Private only. Never copy into a project mirror. */
  recoveryInputs?: Record<string, { input: Values; initialState: Values }>;
  feedbackLimit: number;
};
export function pauseReasons(run: Run): string[] {
  return run.pauseReasons ?? (run.reason ? [run.reason] : []);
}

export function addPauseReason(run: Run, reason: string) {
  run.pauseReasons = [...new Set([...pauseReasons(run), reason])];
  run.reason = reason;
}

export type Outcome =
  | { status:'return'; owner:string; reason:string }
  | { status: 'completed'; output: Values }
  | { status: 'waiting'; waits: string[]; reason?: string }
  | { status: 'paused' }
  | { status: 'cancelled' }
  | { status: 'failed' | 'blocked'; reason: string }
  | { status: 'drain'; nodes: string[] }
  | {
      status: 'expand';
      graph: Graph;
      input: Values;
      version: number;
      limit?: number;
      policy?: FramePolicy;
    };
export type Execution = {
  run: Run;
  frame: Frame;
  slot: Slot;
  node: Node;
  input: Values;
  signal: AbortSignal;
  save: (event?: string) => void;
  paused: () => boolean;
};
export type Handler = Description & {
  /** Opt in only for deterministic computation without shared writes, I/O or waits. */
  recovery?: 'pure';
  executorVersion?: string;
  execute: (ctx: Execution) => Outcome | Promise<Outcome>;
};
export type Registry = (node: Node) => Handler;
export type Store = { save: (run: Run, event: string, slot?: Slot) => void };
export function memoryStore() {
  const snapshots = new Map<string, Run>();
  return {
    save(run: Run) {
      snapshots.set(run.id, structuredClone(run));
    },
    load(id: string) {
      return structuredClone(snapshots.get(id));
    },
  };
}
export const terminal = (status: string) =>
  ['cancelled', 'completed', 'failed', 'blocked', 'superseded'].includes(status);
const drainable = new Set<NodeStatus>(['pending', 'running', 'waiting', 'paused', 'completed', 'expanded']);
export const slots = (f: Frame) => Object.values(f.slots);
function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  const record = value as Values;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + stable(record[key]))
      .join(',') +
    '}'
  );
}
export function* frames(f: Frame): Generator<Frame> {
  yield f;
  for (const s of slots(f)) if (s.child) yield* frames(s.child);
}
function fresh(n: Node, round = 1): Slot {
  const slot: Slot = { id: randomUUID(), node: n.id, status: 'pending', state: {}, revision: 0, round };
  return n.type === 'memory' || n.type === 'note' ? { ...slot, status: 'completed', input: {}, output: {} } : slot;
}
function frame(graph: Graph, input: Values, limit?: number, policy?: FramePolicy): Frame {
  const def = structuredClone(graph);
  return {
    id: randomUUID(),
    graph: def,
    input: structuredClone(input),
    slots: Object.fromEntries(def.nodes.map((n) => [n.id, fresh(n)])),
    history: [],
    status: 'running',
    iteration: 0,
    limit,
    ...(policy ? { policy: structuredClone(policy) } : {}),
  };
}
type Options = {
  handlers: Registry;
  store?: Store;
  stopping?: () => boolean;
  afterCommit?: (notify: () => void) => void;
  concurrency?: number;
  feedbackLimit?: number;
  records?: Record<string, (v: unknown) => boolean>;
  onEnd?: (run: Run) => Promise<void>;
  /** Host work which must settle in the exit slot before its output is published. */
  exitHandler?: (frame: Frame) => Handler['execute'] | undefined;
  onCheckpointFailure?: (cause: Error) => void;
};
function dependencies(f: Frame, s: Slot) {
  const node = f.graph.nodes.find((n) => n.id === s.node);
  const declared = node?.config?.constants;
  const base =
    declared && typeof declared === 'object' && !Array.isArray(declared)
      ? (structuredClone(declared) as Values)
      : {};
  if (s.input) return s.input;
  const incoming = executionEdges(f.graph).filter((e) => e.kind !== 'feedback' && target(e) === s.node);
  const values: Values = {};
  let enabled = false;
  const join = node?.type === 'merge' || node?.type === 'wait';
  // A late exit gate must settle before a skipped input can close a downstream slot.
  if (incoming.some((edge) => !['completed', 'skipped'].includes(f.slots[source(edge)].status))) return;
  for (const edge of incoming) {
    const parent = f.slots[source(edge)];
    if (!['completed', 'skipped'].includes(parent.status)) return;
    const selected = (edge as { case?: string }).case;
    const skipped =
      parent.status === 'skipped' ||
      (edge.when !== undefined && parent.output?.result !== edge.when) ||
      (selected !== undefined && parent.output?.result !== selected);
    if (skipped) {
      if (edge.kind === 'control' || (!join && edge.when !== undefined)) return null;
      if (selected !== undefined) return null;
      continue;
    }
    enabled = true;
    if (edge.kind === 'data') {
      if (Object.hasOwn(parent.output!, edge.from[1])) values[edge.to[1]] = parent.output![edge.from[1]];
      else if (edge.when !== undefined) throw Error('MISSING_BRANCH_VALUE ' + edge.from.join('.'));
    }
  }
  return !enabled && incoming.length && !s.feedback ? null : { ...base, ...values, ...s.feedback };
}
function feedback(f: Frame, edge: Extract<Edge, { kind: 'feedback' }>, out: Values) {
  const reset = loopBody(f.graph, edge);
  for (const key of Object.values(edge.map))
    if (!Object.hasOwn(out, key)) throw Error('MISSING_BRANCH_VALUE ' + key);
  for (const id of reset) {
    if (['running', 'waiting', 'expanded'].includes(f.slots[id].status))
      throw Error('UNSTABLE_FEEDBACK ' + id);
  }
  // A team may spend retries without advancing the graph round.
  f.slots[edge.to].feedbackUsed = f.feedbackCounts?.[edge.from] ?? 0;
  for (const n of f.graph.nodes)
    if (reset.has(n.id)) {
      const old = f.slots[n.id];
      if (old.status !== 'pending') f.history.push(old);
      f.slots[n.id] = fresh(n, old.round + 1);
    }
  f.slots[edge.to].feedback = Object.fromEntries(Object.entries(edge.map).map(([to, key]) => [to, out[key]]));
  f.iteration++;
  const counts = (f.feedbackCounts ??= {});
  counts[edge.from] = (counts[edge.from] ?? 0) + 1;
}
export function createWorkflow(opts: Options) {
  const { handlers, records = {}, concurrency = 8 } = opts;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error('INVALID_CONCURRENCY');
  const feedbackLimit = opts.feedbackLimit ?? 3;
  if (!Number.isSafeInteger(feedbackLimit) || feedbackLimit < 1) throw Error('INVALID_FEEDBACK_LIMIT');
  const controllers = new Map<string, AbortController>();
  const drains = new Map<string, Promise<Run>>();
  const save = (run: Run, event: string, s?: Slot) => {
    run.revision++;
    if (s) s.revision++;
    opts.store?.save(run, event, s);
  };
  function check(g: Graph, input: Values) {
    validate(g, handlers, records);
    const start = g.nodes.find((n) => n.type === 'start');
    if (start && !g.nodes.some((n) => publicInputs.includes(n.type)))
      checkValues(shape(start, handlers).outputs, input, false, records);
  }
  function create(graph: Graph, input: Values, id: string = randomUUID()): Run {
    check(graph, input);
    return {
      id,
      root: frame(graph, input),
      revision: 0,
      status: 'running',
      feedbackLimit,
    };
  }
  function computation(n: Node): Handler | undefined {
    if (n.type === 'condition') return {
      version: 1, executorVersion: 'condition/1', recovery: 'pure',
      ports: () => shape(n, handlers),
      execute({ input }) {
        const result = evaluate(n.config.predicate as Predicate, input);
        return { status: 'completed', output: n.config.binary
          ? binaryOutput(input, String(n.config.passThrough), result) : { ...input, result } };
      },
    };
    if (n.type !== 'module') return;
    const handler = handlers(n);
    return handler.recovery === 'pure' && handler.executorVersion ? handler : undefined;
  }

  function retain(run: Run, s: Slot, attempt: Attempt, phase: NodeFailure['phase'], code: string) {
    attempt.status = 'failed';
    attempt.endedAt = new Date().toISOString();
    s.status = 'failed';
    s.reason = code;
    (run.failures ??= []).push({
      failureId: randomUUID(), attemptId: attempt.id, frameId: attempt.frameId, slotId: s.id,
      nodeId: s.node, round: s.round, occurredAt: attempt.endedAt, phase, code, status: 'pending',
    });
    run.status = 'pausing';
    addPauseReason(run, 'NODE_FAILURE');
  }

  async function compute(run: Run, f: Frame, n: Node, s: Slot, handler: Handler,
    signal: AbortSignal, checkpoint: typeof save) {
    const snapshot = (run.recoveryInputs ??= {})[s.id] ??= structuredClone({
      input: s.input!, initialState: s.state,
    });
    const attempts = run.attempts ??= [];
    const queued = attempts.find(a => a.slotId === s.id && a.status === 'queued');
    const attempt: Attempt = queued ?? {
      id: randomUUID(), slotId: s.id, frameId: f.id, nodeId: n.id, round: s.round,
      number: 1, handlerVersion: handler.version, executorVersion: handler.executorVersion!, status: 'running',
      graphRevision: f.edits?.length ?? 0,
    };
    if (!queued) attempts.push(attempt);
    attempt.status = 'running';
    attempt.executorVersion = handler.executorVersion!;
    attempt.startedAt = new Date().toISOString();
    s.status = 'running';
    checkpoint(run, 'node.claimed', s);
    let phase: NodeFailure['phase'] = 'execute';
    const cancelled = () => signal.aborted || run.status === 'cancelling';
    try {
      // No references to mutable scheduler state or checkpoint callbacks escape this attempt.
      const local = structuredClone({ run, frame: f, slot: s, node: n, input: snapshot.input });
      local.slot.state = structuredClone(snapshot.initialState);
      const result = await handler.execute({ ...local, signal, paused: cancelled,
        save() { throw Error('PURE_CHECKPOINT_FORBIDDEN'); } });
      if (cancelled() || result.status === 'cancelled') {
        if (!cancelled()) control(run, 'cancel', checkpoint);
        s.status = attempt.status = 'cancelled';
      } else if (result.status === 'blocked') {
        fail(run, f, s, result.reason, true);
        attempt.status = 'failed';
      } else if (result.status === 'completed') {
        phase = 'publish';
        publish(run, f, n, s, result.output);
        attempt.status = 'completed';
        delete run.recoveryInputs![s.id];
        if (!Object.keys(run.recoveryInputs!).length) delete run.recoveryInputs;
        for (const failure of run.failures ?? [])
          if (failure.slotId === s.id && failure.status === 'retrying') failure.status = 'resolved';
      } else retain(run, s, attempt, phase, 'EXECUTION_FAILED');
    } catch {
      if (cancelled()) s.status = attempt.status = 'cancelled';
      else if (s.output !== undefined) throw Error('PUBLISH_INTERRUPTED');
      else retain(run, s, attempt, phase, phase === 'publish' ? 'INVALID_OUTPUT' : 'EXECUTION_ERROR');
    }
    attempt.endedAt ??= new Date().toISOString();
    checkpoint(run, 'node.' + s.status, s);
  }

  function retryHandler(node: Node) {
    return node.type === 'agent' ? { ...handlers(node), executorVersion: 'agent' } : computation(node);
  }

  function retryTarget(run: Run, failureId: string) {
    const pending = run.failures?.filter(x => x.status === 'pending') ?? [];
    if (run.status !== 'paused' || run.root.status !== 'running') throw Error('INVALID_STATE');
    if (pending.length > 1) throw Error('MULTIPLE_FAILURES');
    const failure = pending[0];
    const target = [...frames(run.root)].find(f => f.id === failure?.frameId);
    if (!failure || failure.failureId !== failureId || target?.status !== 'running')
      throw Error('NODE_NOT_RETRYABLE');
    const slot = target.slots[failure.nodeId];
    const node = target.graph.nodes.find(n => n.id === failure.nodeId);
    const previous = run.attempts?.filter(a => a.slotId === failure.slotId).at(-1);
    const evidence = run.recoveryInputs?.[failure.slotId];
    if (!slot || !node || !previous || !evidence?.initialState || !evidence.input ||
        previous.id !== failure.attemptId || previous.status !== 'failed' || previous.graphRevision !== 0 ||
        previous.frameId !== target.id || previous.nodeId !== node.id || previous.round !== slot.round ||
        slot.id !== failure.slotId || slot.round !== failure.round ||
        slot.status !== 'failed' || slot.output !== undefined || slot.child || target.edits?.length ||
        stable(slot.input) !== stable(evidence.input)) throw Error('NODE_NOT_RETRYABLE');
    const handler = retryHandler(node);
    if (!handler || handler.version !== previous.handlerVersion) throw Error('INCOMPATIBLE_CHECKPOINT');
    check(target.graph, target.input);
    checkValues(shape(node, handlers).inputs, evidence.input, false, records);
    return { failure, slot, previous, handler };
  }

  function retry(run: Run, failureId: string) {
    const { failure, slot, previous, handler } = retryTarget(run, failureId);
    const id = randomUUID();
    const attempt: Attempt = {
      ...previous, id, number: previous.number + 1, retryOf: previous.id,
      executorVersion: handler.executorVersion!, startedAt: undefined, endedAt: undefined, status: 'queued',
    };
    run.attempts = [...run.attempts!, attempt];
    run.failures = run.failures!.map(x => x === failure ? { ...x, status: 'retrying', retriedBy: id } : x);
    slot.status = 'pending';
    delete slot.reason;
    run.pauseReasons = pauseReasons(run).filter(x => x !== 'NODE_FAILURE');
    run.reason = run.pauseReasons.at(-1);
    if (!run.manualHold && !run.pauseReasons.length) {
      for (const f of frames(run.root))
        for (const s of slots(f)) if (s.status === 'paused') s.status = 'pending';
      run.status = 'running';
    }
    save(run, 'node.retry', slot);
    return id;
  }

  function restore(run: Run) {
    const interrupted: Slot[] = [];
    for (const attempt of run.attempts ?? []) {
      if (attempt.status !== 'queued' && attempt.status !== 'running') continue;
      if (run.status === 'cancelling') continue;
      const frame = [...frames(run.root)].find(f => f.id === attempt.frameId);
      const node = frame?.graph.nodes.find(n => n.id === attempt.nodeId);
      const slot = frame?.slots[attempt.nodeId];
      const handler = node && retryHandler(node);
      if (!handler || handler.version !== attempt.handlerVersion || !slot || slot.id !== attempt.slotId ||
          (frame?.edits?.length ?? 0) !== attempt.graphRevision || slot.round !== attempt.round ||
          !run.recoveryInputs?.[slot.id]) throw Error('INCOMPATIBLE_CHECKPOINT');
      if (attempt.status === 'running' && node?.type !== 'agent') {
        retain(run, slot, attempt, 'execute', 'INTERRUPTED');
        interrupted.push(slot);
      }
    }
    const settle = run.status === 'pausing' && run.failures?.some(x => x.status === 'pending');
    if (run.status !== 'cancelling' && run.failures?.some(x => x.status === 'pending')) run.status = 'paused';
    for (const f of frames(run.root)) {
      check(f.graph, f.input);
      for (const s of slots(f))
        if (
          s.status === 'running' ||
          (s.status === 'paused' && run.status === 'running' && f.status === 'running')
        )
          s.status = 'pending';
    }
    if (interrupted.length) save(run, 'node.interrupted', interrupted[0]);
    else if (settle) save(run, 'run.paused');
    return run;
  }
  function fail(run: Run, f: Frame, s: Slot, reason: string, blocked = false) {
    f.status = s.status = blocked ? 'blocked' : 'failed';
    f.reason = s.reason = reason;
    if (!blocked || f === run.root) {
      run.root.status = f.status;
      run.root.reason = reason;
    }
  }
  function publish(run: Run, f: Frame, n: Node, s: Slot, output: Values) {
    if (n.type !== 'end') checkValues(shape(n, handlers).outputs, output, true, records);
    s.output = structuredClone(output);
    s.status = 'completed';
    const back = f.graph.edges.find(
      (e): e is Extract<Edge, { kind: 'feedback' }> =>
        e.kind === 'feedback' && e.from === n.id && e.when === output.result,
    );
    if (back) {
      if (back.reviewConfirmation) {
        s.status = 'waiting';
        s.reason = 'review_confirmation';
        s.waits = [s.id + '-confirmation'];
        return;
      }
      if ((f.feedbackCounts?.[back.from] ?? 0) >= (back.limit ?? run.feedbackLimit)) {
        s.status = 'waiting';
        s.reason = 'feedback_limit';
        s.waits = [s.id];
        return;
      }
      feedback(f, back, output);
    }
  }
  function expand(
    run: Run,
    s: Slot,
    result: Extract<Outcome, { status: 'expand' }>,
    parentPolicy?: FramePolicy,
  ) {
    if (!Number.isSafeInteger(result.version) || result.version < 1) throw Error('INVALID_VERSION');
    if (s.version != null && s.version >= result.version) throw Error('STALE_VERSION');
    if (s.child?.status === 'running') throw Error('CHILD_STILL_RUNNING');
    if (result.limit !== undefined && (!Number.isSafeInteger(result.limit) || result.limit <= 0))
      throw Error('INVALID_CONCURRENCY');
    check(result.graph, result.input);
    if (s.child) {
      s.child.status = 'superseded';
      (s.past ??= []).push(s.child);
    }
    s.version = result.version;
    s.child = frame(result.graph, result.input, result.limit, result.policy ?? parentPolicy);
    s.status = 'expanded';
  }
  async function perform(run: Run, f: Frame, n: Node, s: Slot, signal: AbortSignal, checkpoint: typeof save, exit?: Handler['execute']) {
    const agent = n.type === 'agent';
    const retry = agent && run.attempts?.find(a => a.slotId === s.id &&
      (a.status === 'queued' || a.status === 'running'));
    if (retry) {
      retry.status = 'running';
      retry.startedAt ??= new Date().toISOString();
    }
    const failed = (reason: string) => {
      if (!agent || s.child || s.output !== undefined) return fail(run, f, s, reason);
      const attempt: Attempt = retry || {
        id: randomUUID(), slotId: s.id, frameId: f.id, nodeId: n.id, round: s.round,
        number: 1, handlerVersion: handlers(n).version, executorVersion: 'agent',
        graphRevision: f.edits?.length ?? 0, status: 'running',
      };
      if (!retry) (run.attempts ??= []).push(attempt);
      retain(run, s, attempt, 'execute', reason);
    };
    const ctx: Execution = {
      run,
      frame: f,
      slot: s,
      node: n,
      input: agent ? structuredClone(s.input!) : s.input!,
      signal,
      save: (e = 'node.checkpoint') => checkpoint(run, e, s),
      paused: () =>
        !!opts.stopping?.() || run.status === 'pausing' || run.status === 'paused' || f.status !== 'running',
    };
    let returned = false;
    try {
      const result = await (exit ? exit(ctx) : handlers(n).execute(ctx));
      returned = true;
      if (signal.aborted || run.status === 'cancelling') s.status = 'cancelled';
      else if (!result || typeof result !== 'object') throw Error('INVALID_OUTCOME');
      else if (result.status === 'completed') publish(run, f, n, s, result.output);
      else if(result.status==='return'){
        const paths=f.graph.edges.filter((e):e is Extract<Edge,{kind:'feedback'}> =>
          e.kind==='feedback' && e.to===result.owner && loopBody(f.graph,e).has(n.id));
        if(paths.length!==1)throw Error('INVALID_FEEDBACK');
        const back=paths[0];
        s.status='blocked';
        s.reason=result.reason;
        feedback(f,back,Object.fromEntries(Object.values(back.map).map(k=>[k,result.reason])));
      }
      else if (result.status === 'waiting') {
        if (!Array.isArray(result.waits) || !result.waits.length) throw Error('MISSING_WAIT_SOURCE');
        if (
          result.waits.some((id) => typeof id !== 'string' || !id) ||
          new Set(result.waits).size !== result.waits.length
        )
          throw Error('INVALID_WAIT_SOURCE');
        s.status = 'waiting';
        s.waits = result.waits;
        s.reason = result.reason;
      } else if (result.status === 'cancelled') control(run, 'cancel', checkpoint);
      else if (result.status === 'paused') s.status = 'paused';
      else if (result.status === 'drain') {
        const child = s.child;
        if (!child || child.status !== 'blocked') throw Error('INVALID_DRAIN');
        if (
          !Array.isArray(result.nodes) ||
          !result.nodes.length ||
          result.nodes.some(
            (id) =>
              typeof id !== 'string' ||
              !Object.hasOwn(child.slots, id) ||
              !drainable.has(child.slots[id].status),
          )
        )
          throw Error('INVALID_DRAIN');
        child.draining = result.nodes;
        child.status = 'running';
        s.status = 'expanded';
      } else if (result.status === 'expand') expand(run, s, result, f.policy);
      else if (result.status === 'failed' || result.status === 'blocked')
        result.status === 'blocked' ? fail(run, f, s, result.reason, true) : failed(result.reason);
      else throw Error('INVALID_OUTCOME');
    } catch (error) {
      if (signal.aborted) s.status = 'cancelled';
      else if (returned) fail(run, f, s, (error as Error).message);
      else failed((error as Error).message);
    }
    if (agent && (s.status === 'completed' || s.output !== undefined || f.slots[n.id] !== s)) {
      if (run.recoveryInputs) {
        delete run.recoveryInputs[s.id];
        if (!Object.keys(run.recoveryInputs).length) delete run.recoveryInputs;
      }
      if (retry) {
        retry.status = 'completed';
        retry.endedAt = new Date().toISOString();
      }
      for (const failure of run.failures ?? [])
        if (failure.slotId === s.id && failure.status === 'retrying') failure.status = 'resolved';
    }
    checkpoint(run, 'node.' + s.status, s);
  }
  async function drain(run: Run) {
    const controller = new AbortController();
    controllers.set(run.id, controller);
    const active = new Map<string, Promise<void>>();
    let fault: Error | undefined;
    // Stop every branch of this drain before another checkpoint can publish the failed mutation.
    function checkpoint(run: Run, event: string, slot?: Slot) {
      if (fault) throw fault;
      try {
        save(run, event, slot);
      } catch (cause) {
        fault = cause instanceof Error ? cause : new Error('CHECKPOINT_FAILED', { cause });
        controller.abort(fault);
        opts.onCheckpointFailure?.(fault);
        throw fault;
      }
    }
    function schedule(f: Frame): boolean {
      let changed = false;
      if (f.status !== 'running') return false;
      for (const n of f.graph.nodes) {
        if (fault) throw fault;
        if (run.status !== 'running' || run.root.status !== 'running' || f.status !== 'running') break;
        const s = f.slots[n.id];
        if (f.draining && !f.draining.includes(n.id)) continue;
        try {
          if (s.status === 'expanded' && s.child) {
            changed = schedule(s.child) || changed;
            if (s.child.status === 'running' || slots(s.child).some((c) => active.has(c.id))) continue;
            if (n.type === 'subgraph' || handlers(n).auto === true) {
              if (s.child.status === 'completed') publish(run, f, n, s, s.child.output!);
              else fail(run, f, s, s.child.reason ?? 'CHILD_FAILED', s.child.status === 'blocked');
              checkpoint(run, (n.type === 'subgraph' ? 'subgraph.' : 'node.') + s.status, s);
              changed = true;
              continue;
            }
            s.status = 'pending';
          }
          if (s.status !== 'pending' || active.has(s.id)) continue;
          if ((s.reason === 'feedback_limit' || s.reason === 'review_confirmation') && s.output) {
            const back = f.graph.edges.find(
              (e): e is Extract<Edge, { kind: 'feedback' }> =>
                e.kind === 'feedback' && e.from === n.id && e.when === s.output?.result,
            );
            if (!back) throw Error('INVALID_FEEDBACK ' + n.id);
            const resume = s.reviewResume;
            if (back.reviewConfirmation && !resume) throw Error('INVALID_REVIEW_RESUME');
            if (s.reason === 'review_confirmation') {
              if (!resume || !back.reviewConfirmation) throw Error('INVALID_REVIEW_RESUME');
              if (resume.action === 'revise' &&
                  (f.feedbackCounts?.[back.from] ?? 0) >= (back.limit ?? run.feedbackLimit)) {
                s.status = 'waiting';
                s.reason = 'feedback_limit';
                s.waits = [s.id];
                checkpoint(run, 'node.waiting', s);
                changed = true;
                continue;
              }
            }
            s.status = 'completed';
            delete s.waits;
            delete s.reason;
            if (resume?.action === 'recheck') {
              for (const id of [resume.node, n.id]) {
                const old = f.slots[id];
                f.history.push(old);
                f.slots[id] = fresh(f.graph.nodes.find(x => x.id === id)!, old.round);
                f.slots[id].recheck = (old.recheck ?? 0) + 1;
              }
              f.slots[resume.node].state.recheckReason = resume.reason ?? '';
              checkpoint(run, 'review.restarted', s);
              changed = true;
              continue;
            }
            if (resume?.action === 'accept_current') {
              s.state.originalOutput = s.output;
              s.output = { result: true, yes: resume.text };
              checkpoint(run, 'review.unreviewed', s);
              changed = true;
              continue;
            }
            feedback(f, back, resume ? { no: resume.feedback } : s.output);
            checkpoint(run, 'feedback.started', s);
            changed = true;
            continue;
          }
          if (n.config.disabled === true) {
            s.status = 'skipped';
            changed = true;
            checkpoint(run, 'node.skipped', s);
            continue;
          }
          if (
            active.size >= concurrency ||
            (f.limit && slots(f).filter((x) => active.has(x.id)).length >= f.limit)
          )
            continue;
          const exit = n.type === 'end' ? opts.exitHandler?.(f) : undefined;
          if (exit && f.graph.nodes.some(other => other.type !== 'end' &&
              !['completed', 'skipped'].includes(f.slots[other.id].status))) continue;
          const input = run.recoveryInputs?.[s.id]?.input ?? dependencies(f, s);
          if (input === undefined) continue;
          changed = true;
          if (input === null) {
            s.status = 'skipped';
            checkpoint(run, 'node.skipped', s);
            continue;
          }
          checkValues(shape(n, handlers).inputs, input, false, records);
          s.input = input;
          delete s.waits;
          delete s.reason;
          switch (exit ? undefined : n.type) {
            case 'start':
              publish(run, f, n, s, f.input);
              break;
            case 'end':
              publish(run, f, n, s, input);
              break;

            case 'subgraph':
              expand(
                run,
                s,
                { status: 'expand', graph: n.config.graph as Graph, input, version: 1 },
                f.policy,
              );
              break;
            default: {
              const pure = !exit && computation(n);
              if (!pure && n.type !== 'agent' && run.recoveryInputs?.[s.id]) throw Error('INCOMPATIBLE_CHECKPOINT');
              const work = (pure ? compute(run, f, n, s, pure, controller.signal, checkpoint) : (() => {
                if (n.type === 'agent') {
                  (run.recoveryInputs ??= {})[s.id] ??= structuredClone({ input, initialState: s.state });
                  s.input = structuredClone(run.recoveryInputs[s.id].input);
                }
                s.status = 'running';
                checkpoint(run, 'node.claimed', s);
                return perform(run, f, n, s, controller.signal, checkpoint, exit);
              })())
                .catch((e) => {
                  fault ??= e;
                  controller.abort(fault);
                })
                .finally(() => active.delete(s.id));
              active.set(s.id, work);
              continue;
            }
          }
        } catch (e) {
          if (fault) throw fault;
          fail(run, f, s, (e as Error).message);
          changed = true;
        }
        checkpoint(run, 'node.' + s.status, s);
      }
      if (f.status === 'running' && f.draining && f.draining.every((id) => terminal(f.slots[id].status))) {
        delete f.draining;
        f.status = 'blocked';
        changed = true;
      }
      if (f.status === 'running' && slots(f).every((s) => ['completed', 'skipped'].includes(s.status))) {
        const ends = f.graph.nodes.filter((n) => n.type === 'end' && f.slots[n.id].status === 'completed');
        if (ends.length > 1 || (!ends.length && f.graph.nodes.some((node) => node.type === 'end'))) {
          f.status = 'failed';
          f.reason = 'INVALID_ACTIVE_EXITS';
          run.root.status = 'failed';
          run.root.reason = f.reason;
        } else {
          f.output = ends.length ? f.slots[ends[0].id].output : undefined;
          f.status = 'completed';
        }
        changed = true;
      }
      return changed;
    }
    try {
      while (true) {
        if (fault) throw fault;
        while (
          !opts.stopping?.() &&
          run.status === 'running' &&
          run.root.status === 'running' &&
          schedule(run.root)
        ) {}
        if (!active.size) break;
        await Promise.race(active.values());
      }
      if (opts.stopping?.() && run.status === 'running' && run.root.status === 'running') {
        checkpoint(run, 'run.suspended');
        return run;
      }
      if (run.status === 'cancelling') {
        for (const f of frames(run.root)) {
          if (f.status === 'running') f.status = 'cancelled';
          for (const s of slots(f)) if (!terminal(s.status) && s.status !== 'skipped') s.status = 'cancelled';
        }
        run.status = 'cancelled';
      } else if (run.root.status !== 'running') {
        run.status = run.root.status === 'superseded' ? 'failed' : run.root.status;
        run.reason = run.root.reason;
      } else if (run.status === 'pausing') run.status = 'paused';
      else if ([...frames(run.root)].some((f) => slots(f).some((s) => s.status === 'waiting')))
        run.status = 'waiting';
      else {
        run.status = 'failed';
        run.reason = 'NO_PROGRESS';
      }
      if (terminal(run.status)) await opts.onEnd?.(run);
      checkpoint(run, 'run.' + run.status);
      return run;
    } catch (error) {
      controller.abort(error);
      await Promise.allSettled(active.values());
      throw fault ?? error;
    } finally {
      controllers.delete(run.id);
    }
  }
  function pump(run: Run): Promise<Run> {
    const pending = drains.get(run.id);
    if (pending) return pending;
    if (terminal(run.status) || run.status === 'paused' || run.status === 'waiting')
      return Promise.resolve(run);
    const result = Promise.resolve()
      .then(() => drain(run))
      .finally(() => drains.delete(run.id));
    drains.set(run.id, result);
    return result;
  }
  function wake(run: Run, id: string) {
    if (terminal(run.status) || run.status === 'cancelling') return false;
    for (const f of frames(run.root))
      if (f.status === 'running')
        for (const s of slots(f)) {
          if (
            s.status !== 'waiting' ||
            !s.waits?.includes(id) ||
            (f.draining && !f.draining.includes(s.node))
          )
            continue;
          s.status = 'pending';
          if (run.status === 'waiting') run.status = 'running';
          save(run, 'node.ready', s);
          return true;
        }
    return false;
  }
  function control(run: Run, action: 'pause' | 'resume' | 'cancel', persist: typeof save) {
    if (terminal(run.status) || run.status === 'cancelling') throw Error('INVALID_STATE');
    if (action === 'resume') {
      if (run.status !== 'paused') throw Error('NOT_PAUSED');
      if (run.failures?.some(x => x.status === 'pending')) throw Error('NODE_FAILURE');
      for (const f of frames(run.root))
        for (const s of slots(f)) if (s.status === 'paused') s.status = 'pending';
      run.status = 'running';
    } else if (action === 'pause') {
      if (run.status === 'running' || run.status === 'waiting') run.status = 'pausing';
    } else {
      run.status = 'cancelling';
      run.failures = run.failures?.map(x => x.status === 'resolved' ? x : { ...x, status: 'abandoned' });
      run.attempts = run.attempts?.map(a => a.status === 'queued' ? { ...a, status: 'cancelled' } : a);
      const controller = controllers.get(run.id);
      if (opts.afterCommit) opts.afterCommit(() => controller?.abort());
      else controller?.abort();
    }
    persist(run, 'run.' + run.status);
  }
  function editGraph(
    run: Run,
    frameId: string,
    edit: GraphEditOperation,
    info: { by: string; nodeInvocationId: string; reason?: string },
  ): GraphEditRecord {
    const f = [...frames(run.root)].find((item) => item.id === frameId);
    if (!f) throw Error('FRAME_NOT_FOUND');
    if (f.status !== 'running' || terminal(run.status)) throw Error('FRAME_NOT_RUNNING');
    if (f.draining) throw Error('FRAME_DRAINING');
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) throw Error('INVALID_GRAPH_EDIT');
    for (const key of Object.keys(edit))
      if (!['addNodes', 'updateNodes', 'removeNodes', 'addEdges', 'removeEdges'].includes(key))
        throw Error('INVALID_GRAPH_EDIT ' + key);
    const before = { nodes: f.graph.nodes.length, edges: f.graph.edges.length };
    const next = structuredClone(f.graph);
    const addedNodes: GraphEditRecord['changes']['addedNodes'] = [];
    const updatedNodes: GraphEditRecord['changes']['updatedNodes'] = [];
    const removedNodes: GraphEditRecord['changes']['removedNodes'] = [];
    const addedEdges: Edge[] = [];
    const removedEdges: Edge[] = [];
    const summary = (n: Node): GraphEditRecord['changes']['addedNodes'][number] => ({
      id: n.id,
      type: n.type,
      ...(n.label !== undefined ? { label: n.label } : {}),
    });
    const requireArray = (value: unknown, name: string): unknown[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value)) throw Error('INVALID_GRAPH_EDIT ' + name);
      return value;
    };
    const requirePending = (id: string) => {
      const s = f.slots[id];
      if (s && s.status !== 'pending') throw Error('NODE_NOT_PENDING ' + id + ' ' + s.status);
    };
    const started = (id: string) =>
      f.slots[id]?.input !== undefined ||
      f.history.some((slot) => slot.node === id && slot.input !== undefined);
    const requireUnusedPool = (id: string) => {
      if (
        f.graph.edges.some((edge) => edge.kind === 'memory' && source(edge) === id && started(target(edge)))
      )
        throw Error('MEMORY_POOL_IN_USE ' + id);
    };
    for (const raw of requireArray(edit.removeNodes, 'removeNodes')) {
      if (typeof raw !== 'string') throw Error('INVALID_GRAPH_EDIT removeNodes');
      const node = next.nodes.find((item) => item.id === raw);
      if (!node) throw Error('NODE_NOT_FOUND ' + raw);
      const s = f.slots[raw];
      if (node.type === 'memory') requireUnusedPool(raw);
      else if (s && !['pending', 'skipped'].includes(s.status))
        throw Error('NODE_NOT_PENDING ' + raw + ' ' + s.status);
      next.nodes = next.nodes.filter((item) => item.id !== raw);
      next.edges = next.edges.filter((edge) => {
        if (source(edge) !== raw && target(edge) !== raw) return true;
        if (edge.kind === 'memory') requireUnusedPool(source(edge));
        removedEdges.push(edge);
        return false;
      });
      removedNodes.push(summary(node));
    }
    for (const raw of requireArray(edit.updateNodes, 'updateNodes')) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw Error('INVALID_GRAPH_EDIT updateNodes');
      const patch = raw as {
        id?: unknown;
        label?: unknown;
        config?: unknown;
      };
      for (const key of Object.keys(patch))
        if (!['id', 'label', 'config'].includes(key)) throw Error('INVALID_GRAPH_EDIT updateNodes ' + key);
      if (typeof patch.id !== 'string') throw Error('INVALID_GRAPH_EDIT updateNodes');
      const node = next.nodes.find((item) => item.id === patch.id);
      if (!node) throw Error('NODE_NOT_FOUND ' + patch.id);
      if (node.type === 'memory') requireUnusedPool(patch.id);
      else requirePending(patch.id);
      if (patch.label === undefined && patch.config === undefined)
        throw Error('INVALID_GRAPH_EDIT updateNodes');
      const prior = {
        ...(node.label !== undefined ? { label: node.label } : {}),
        config: structuredClone(node.config),
      };
      if (patch.label !== undefined) {
        if (patch.label === null) delete node.label;
        else if (typeof patch.label === 'string') node.label = patch.label;
        else throw Error('INVALID_GRAPH_EDIT label');
      }
      if (patch.config !== undefined) {
        if (!patch.config || typeof patch.config !== 'object' || Array.isArray(patch.config))
          throw Error('INVALID_GRAPH_EDIT config');
        node.config = structuredClone(patch.config as Values);
      }
      updatedNodes.push({
        id: patch.id,
        before: prior,
        after: {
          ...(node.label !== undefined ? { label: node.label } : {}),
          config: structuredClone(node.config),
        },
      });
    }
    for (const raw of requireArray(edit.addNodes, 'addNodes')) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('INVALID_GRAPH_EDIT addNodes');
      const node = structuredClone(raw as Node);
      if (typeof node.id !== 'string' || !node.id) throw Error('INVALID_GRAPH_EDIT addNodes');
      if (next.nodes.some((item) => item.id === node.id) || Object.hasOwn(f.slots, node.id))
        throw Error('NODE_EXISTS ' + node.id);
      next.nodes.push(node);
      addedNodes.push(summary(node));
    }
    const match = (edge: Edge) => next.edges.find((item) => stable(item) === stable(edge));
    for (const raw of requireArray(edit.removeEdges, 'removeEdges')) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw Error('INVALID_GRAPH_EDIT removeEdges');
      const edge = raw as Edge;
      const found = match(edge);
      if (!found) throw Error('EDGE_NOT_FOUND');
      const to = target(found);
      if (found.kind === 'memory') requireUnusedPool(source(found));
      if (!addedNodes.some((item) => item.id === to)) requirePending(to);
      next.edges = next.edges.filter((item) => item !== found);
      removedEdges.push(found);
    }
    for (const raw of requireArray(edit.addEdges, 'addEdges')) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('INVALID_GRAPH_EDIT addEdges');
      const edge = structuredClone(raw as Edge);
      if (!edge.from || !edge.to) throw Error('INVALID_GRAPH_EDIT addEdges');
      const from = source(edge);
      const to = target(edge);
      if (edge.kind === 'memory') requireUnusedPool(from);
      if (!next.nodes.some((item) => item.id === from) || !next.nodes.some((item) => item.id === to))
        throw Error('NODE_NOT_FOUND ' + (next.nodes.some((item) => item.id === from) ? to : from));
      if (!addedNodes.some((item) => item.id === to)) requirePending(to);
      if (next.edges.some((item) => stable(item) === stable(edge))) throw Error('DUPLICATE_EDGE');
      next.edges.push(edge);
      addedEdges.push(edge);
    }
    validate(next, handlers, records);
    f.graph = next;
    for (const node of removedNodes) delete f.slots[node.id];
    for (const node of addedNodes) {
      const added = next.nodes.find((item) => item.id === node.id)!;
      f.slots[node.id] = fresh(added);
    }
    const record: GraphEditRecord = {
      id: randomUUID(),
      at: new Date().toISOString(),
      by: info.by,
      nodeInvocationId: info.nodeInvocationId,
      ...(info.reason ? { reason: info.reason } : {}),
      before,
      after: { nodes: next.nodes.length, edges: next.edges.length },
      changes: { addedNodes, updatedNodes, removedNodes, addedEdges, removedEdges },
    };
    (f.edits ??= []).push(record);
    return record;
  }
  return {
    create,
    restore,
    retryTarget,
    retry,
    pump,
    wake,
    editGraph,
    command(run: Run, action: 'pause' | 'resume' | 'cancel') {
      control(run, action, save);
    },
    async start(graph: Graph, input: Values) {
      const run = create(graph, input);
      save(run, 'run.created');
      return pump(run);
    },
  };
}
