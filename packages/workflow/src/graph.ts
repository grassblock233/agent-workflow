export type Values = Record<string, unknown>;
export type Ports = Record<string, string>;
export type Shape = { inputs: Ports; outputs: Ports };
export type Kind =
  | 'start'
  | 'end'
  | 'agent'
  | 'tool'
  | 'module'
  | 'call'
  | 'condition'
  | 'subgraph'
  | 'constant'
  | 'input'
  | 'file'
  | 'directory'
  | 'text'
  | 'template'
  | 'result'
  | 'concat'
  | 'extract'
  | 'branch'
  | 'merge'
  | 'wait'
  | 'loop'
  | 'question'
  | 'confirm'
  | 'memory'
  | 'note';
export type Node = { id: string; type: Kind; config: Values; label?: string };
export const memoryAccess = ['read', 'write', 'readwrite'] as const;
export type MemoryAccess = (typeof memoryAccess)[number];
export type MemoryEdge = {
  kind: 'memory';
  from: [poolNodeId: string, access: MemoryAccess];
  to: [agentNodeId: string, port: 'memory'];
  when?: never;
  case?: never;
};
export type Edge =
  | MemoryEdge
  | { kind: 'data'; from: [string, string]; to: [string, string]; when?: boolean; case?: string }
  | { kind: 'control'; from: string; to: string; when?: boolean; case?: string }
  | {
      kind: 'feedback';
      from: string;
      to: string;
      when: boolean;
      map: Record<string, string>;
      reviewConfirmation?: { initial?: 'none' | 'all' | 'critical'; additions?: boolean; acceptRisk?: boolean };
      limit?: number;
    };
export type Graph = { nodes: Node[]; edges: (Edge & { id?: string })[] };
/** Limits attached to a frame for runtime member management and graph editing. */
export type FramePolicy = {
  /** Maximum members per management scope. */
  members?: number;
  /** Nested management depth; 0 disables management inside members. */
  depth?: number;
  /** Agent template ids that managers may invite; omitted means every project template. */
  templates?: string[];
  /** Model ids that members may use; omitted means the manager's model only. */
  models?: string[];
};
export type GraphEditNodeSummary = { id: string; type: Kind; label?: string };
export type GraphEditOperation = {
  addNodes?: Node[];
  updateNodes?: { id: string; label?: string; config?: Values }[];
  removeNodes?: string[];
  addEdges?: Edge[];
  removeEdges?: Edge[];
};
export type GraphEditRecord = {
  id: string;
  at: string;
  by: string;
  nodeInvocationId: string;
  reason?: string;
  before: { nodes: number; edges: number };
  after: { nodes: number; edges: number };
  changes: {
    addedNodes: GraphEditNodeSummary[];
    updatedNodes: {
      id: string;
      before: { label?: string; config: Values };
      after: { label?: string; config: Values };
    }[];
    removedNodes: GraphEditNodeSummary[];
    addedEdges: Edge[];
    removedEdges: Edge[];
  };
};
export type Predicate =
  | { op: 'and' | 'or'; args: Predicate[] }
  | { op: 'not'; arg: Predicate }
  | {
      op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'contains' | 'exists';
      input: string;
      value?: unknown;
    };
export type Description = {
  version: number;
  /** Publish the child frame output automatically when an expanded node's child finishes. */
  auto?: boolean;
  form?: Values;
  title?: string;
  ports: (config: Values) => Shape;
  validate?: (config: Values) => void;
};
export type Describe = (node: Node) => Description;
export const kinds: Kind[] = [
  'start',
  'end',
  'agent',
  'tool',
  'module',
  'call',
  'condition',
  'subgraph',
  'constant',
  'input',
  'file',
  'directory',
  'text',
  'template',
  'result',
  'concat',
  'extract',
  'branch',
  'merge',
  'wait',
  'loop',
  'question',
  'confirm',
  'memory',
  'note',
];
export const publicInputs: Kind[] = ['input', 'file', 'directory'];
export const builtinTypes = [
  'String',
  'Number',
  'Boolean',
  'JSON',
  'File',
  'Directory',
  'Model',
  'Tool',
  'Agent',
  'Subgraph',
  'GitWorktree',
];
const resource = (v: unknown) => typeof v === 'string' || (!!v && typeof v === 'object' && !Array.isArray(v));
export const builtinRecords: Record<string, (v: unknown) => boolean> = {
  File: (v) => typeof v === 'string' && v.length > 0,
  Directory: (v) => typeof v === 'string' && v.length > 0,
  Model: resource,
  Tool: resource,
  Agent: resource,
  Subgraph: resource,
  GitWorktree: resource,
};
export const allRecords = (records: Record<string, (v: unknown) => boolean> = {}) => ({
  ...builtinRecords,
  ...records,
});
export const operators = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'exists', 'and', 'or', 'not'];
export const source = (edge: Edge) =>
  edge.kind === 'data' || edge.kind === 'memory' ? edge.from[0] : edge.from;
export const target = (edge: Edge) => (edge.kind === 'data' || edge.kind === 'memory' ? edge.to[0] : edge.to);
export const executionEdges = (graph: Graph) =>
  graph.edges.filter((edge): edge is Exclude<Edge, MemoryEdge> => edge?.kind !== 'memory');

export type MemoryConfig = { name: string; description?: string; maxEntries: number; maxChars: number };
export function memoryConfig(config: Values): MemoryConfig {
  if (Object.keys(config).some((key) => !['name', 'description', 'maxEntries', 'maxChars'].includes(key)))
    throw Error('INVALID_MEMORY_CONFIG');
  const { name, description, maxEntries = 20, maxChars = 5000 } = config;
  if (typeof name !== 'string' || !name.trim()) throw Error('INVALID_MEMORY_NAME');
  if (description !== undefined && typeof description !== 'string') throw Error('INVALID_MEMORY_DESCRIPTION');
  if (
    typeof maxEntries !== 'number' ||
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    typeof maxChars !== 'number' ||
    !Number.isSafeInteger(maxChars) ||
    maxChars < 1
  )
    throw Error('INVALID_MEMORY_CAPACITY');
  return { name: name.trim(), ...(description === undefined ? {} : { description }), maxEntries, maxChars };
}

export function validateMemoryEdge(graph: Graph, edge: MemoryEdge, peers: readonly Edge[] = graph.edges) {
  if (
    Object.keys(edge).some((key) => !['id', 'kind', 'from', 'to'].includes(key)) ||
    !Array.isArray(edge.from) ||
    edge.from.length !== 2 ||
    !Array.isArray(edge.to) ||
    edge.to.length !== 2 ||
    !memoryAccess.includes(edge.from[1]) ||
    edge.to[1] !== 'memory'
  )
    throw Error('INVALID_MEMORY_EDGE');
  const pool = graph.nodes.find(({ id }) => id === source(edge));
  const agent = graph.nodes.find(({ id }) => id === target(edge));
  if (pool?.type !== 'memory' || agent?.type !== 'agent' || agent.config.stage ||
      (agent.config.mode !== undefined && agent.config.mode !== 'normal')) throw Error('INVALID_MEMORY_EDGE');
  const name = memoryConfig(pool.config).name.normalize('NFC');
  for (const other of peers) {
    if (other?.kind !== 'memory' || !Array.isArray(other.from) || !Array.isArray(other.to)) continue;
    if (target(other) !== agent.id) continue;
    if (source(other) === pool.id) throw Error('DUPLICATE_MEMORY_EDGE');
    const candidate = graph.nodes.find(({ id }) => id === source(other));
    if (candidate?.type === 'memory' && memoryConfig(candidate.config).name.normalize('NFC') === name)
      throw Error('DUPLICATE_MEMORY_NAME ' + name);
  }
}
export function json(value: unknown, seen = new Set<unknown>()) {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return;
  if (
    typeof value !== 'object' ||
    seen.has(value) ||
    (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
  )
    throw Error('INVALID_JSON');
  seen.add(value);
  for (const [key, v] of Object.entries(value)) {
    if (
      /^(?:__proto__|prototype|constructor|api[_-]?key|authorization|password|secret|script|eval|function|processHandle|agentHandle|instanceId|agentInstanceId)$/i.test(
        key,
      )
    )
      throw Error('FORBIDDEN_FIELD ' + key);
    json(v, seen);
  }
  seen.delete(value);
}
export function evaluate(p: Predicate, input: Values): boolean {
  if (p.op === 'and') return p.args.every((x) => evaluate(x, input));
  if (p.op === 'or') return p.args.some((x) => evaluate(x, input));
  if (p.op === 'not') return !evaluate(p.arg, input);
  if (!('input' in p)) throw Error('INVALID_PREDICATE');
  const left = input[p.input],
    right = p.value;
  switch (p.op) {
    case 'exists':
      return Object.hasOwn(input, p.input) && left != null;
    case 'contains':
      return typeof left === 'string' && typeof right === 'string'
        ? left.includes(right)
        : Array.isArray(left) && left.includes(right);
    case 'eq':
      return left === right;
    case 'ne':
      return left !== right;
    default:
      if (typeof left !== 'number' || typeof right !== 'number') throw Error('NUMBER_REQUIRED');
      if (p.op === 'lt') return left < right;
      if (p.op === 'lte') return left <= right;
      if (p.op === 'gt') return left > right;
      if (p.op === 'gte') return left >= right;
      throw Error('INVALID_PREDICATE');
  }
}
export const baseType = (v: string) => v.replace(/\?$/, '');
export function checkPredicate(p: Predicate, ports: Ports) {
  if (!p || !operators.includes(p.op)) throw Error('INVALID_PREDICATE');
  if (p.op === 'and' || p.op === 'or') {
    if ('arg' in p || !Array.isArray(p.args) || !p.args.length) throw Error('INVALID_PREDICATE');
    for (const sub of p.args) checkPredicate(sub, ports);
  } else if (p.op === 'not') {
    if ('args' in p) throw Error('INVALID_PREDICATE');
    checkPredicate(p.arg, ports);
  } else {
    if (!('input' in p) || typeof p.input !== 'string' || 'arg' in p || 'args' in p)
      throw Error('INVALID_PREDICATE');
    if (!Object.hasOwn(ports, p.input) || (p.op !== 'exists' && !Object.hasOwn(p, 'value')))
      throw Error('INVALID_CONDITION_INPUT');
    if (p.op === 'exists') return;
    const type = baseType(ports[p.input]);
    const value = p.value;
    const builtin = builtinTypes.includes(type);
    const stringType = ['String', 'File', 'Directory'].includes(type);
    if (['lt', 'lte', 'gt', 'gte'].includes(p.op)) {
      if (typeof value !== 'number' || (builtin && type !== 'Number' && type !== 'JSON'))
        throw Error('INVALID_CONDITION_TYPE ' + p.input);
    } else if (p.op === 'contains') {
      if ((builtin && !stringType && type !== 'JSON') || (stringType && typeof value !== 'string'))
        throw Error('INVALID_CONDITION_TYPE ' + p.input);
    } else if (
      (type === 'String' && typeof value !== 'string') ||
      (type === 'Number' && typeof value !== 'number') ||
      (type === 'Boolean' && typeof value !== 'boolean')
    )
      throw Error('INVALID_CONDITION_TYPE ' + p.input);
  }
}
export function checkValue(
  key: string,
  type: string,
  value: unknown,
  records: Record<string, (v: unknown) => boolean> = {},
) {
  json(value);
  const known = allRecords(records),
    t = baseType(type);
  if (
    t === 'JSON' ||
    (t === 'String' && typeof value === 'string') ||
    (t === 'Number' && typeof value === 'number') ||
    (t === 'Boolean' && typeof value === 'boolean') ||
    (Object.hasOwn(known, t) && known[t](value))
  )
    return;
  throw Error('PORT_TYPE ' + key + ' ' + type);
}
export function checkValues(
  spec: Ports,
  data: Values,
  output: boolean,
  records: Record<string, (v: unknown) => boolean> = {},
) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('INVALID_VALUES');
  for (const [key, type] of Object.entries(spec)) {
    const v = data[key];
    if (!Object.hasOwn(data, key) || v === undefined) {
      if (type.endsWith('?')) continue;
      throw Error((output ? 'MISSING_REQUIRED_OUTPUT ' : 'MISSING_REQUIRED_INPUT ') + key);
    }
    checkValue(key, type, v, records);
  }
  for (const k of Object.keys(data)) if (!Object.hasOwn(spec, k)) throw Error('UNDECLARED_PORT ' + k);
}
export function endpoints(graph: Graph): Shape {
  const ends = graph.nodes.filter((n) => n.type === 'end');
  const inputs = (graph.nodes.find((n) => n.type === 'start')?.config.outputs as Ports) ?? {};
  const outputs = (ends[0]?.config.inputs as Ports) ?? {};
  for (const end of ends.slice(1)) {
    if (
      JSON.stringify(Object.entries(end.config.inputs ?? {}).sort()) !==
      JSON.stringify(Object.entries(outputs).sort())
    )
      throw Error('SUBGRAPH_EXIT_SHAPE');
  }
  return { inputs, outputs };
}
export function shape(n: Node, describe: Describe): Shape {
  const c = n.config;
  switch (n.type) {
    case 'start':
      return { inputs: {}, outputs: (c.outputs ?? {}) as Ports };
    case 'end':
      return { inputs: (c.inputs ?? {}) as Ports, outputs: {} };
    case 'condition': {
      const inputs = c.inputs as Ports;
      checkPredicate(c.predicate as Predicate, inputs);
      if (c.binary === true) return binaryShape(inputs, c.passThrough);
      return { inputs, outputs: { ...inputs, result: 'Boolean' } };
    }
    case 'subgraph':
      return endpoints(c.graph as Graph);
    case 'memory':
      memoryConfig(c);
      return { inputs: {}, outputs: {} };
    default: {
      const handler = describe(n);
      if (!handler) throw Error('UNKNOWN_HANDLER');
      if (c.implementation !== undefined) throw Error('INVALID_VERSION');
      handler.validate?.(c);
      return handler.ports(c);
    }
  }
}
export function binaryShape(inputs: Ports, pass: unknown): Shape {
  if (typeof pass !== 'string' || !Object.hasOwn(inputs, pass)) throw Error('INVALID_PASS_THROUGH');
  return { inputs, outputs: { yes: 'String?', no: 'String?', result: 'Boolean' } };
}

export function binaryOutput(input: Values, pass: string, result: boolean): Values {
  return Object.hasOwn(input, pass) ? { result, [result ? 'yes' : 'no']: input[pass] } : { result };
}

export type BackEdge = Extract<Edge, { kind: 'feedback' }>;
export function loopBody(graph: Graph, back: BackEdge) {
  const edges = executionEdges(graph).filter((e) => e.kind !== 'feedback');
  const downstream = new Set([back.to]),
    upstream = new Set([back.from]);
  for (const id of downstream) for (const e of edges) if (source(e) === id) downstream.add(target(e));
  for (const id of upstream) for (const e of edges) if (target(e) === id) upstream.add(source(e));
  return new Set([...downstream].filter((id) => upstream.has(id)));
}

export const validGraphId = (id: unknown): id is string =>
  typeof id === 'string' && /^[\p{L}\p{N}_:.-]+$/u.test(id) && !Object.hasOwn(Object.prototype, id);
export function validate(
  graph: Graph,
  describe: Describe,
  records: Record<string, (v: unknown) => boolean> = {},
  path = 'root',
  mode: 'run' | 'draft' = 'run',
) {
  const fail = (message: string): never => {
    throw Error(path + ' ' + message);
  };
  if (path === 'root') json(graph);
  if (
    !Array.isArray(graph?.nodes) ||
    !Array.isArray(graph?.edges) ||
    Object.keys(graph).some((k) => k !== 'nodes' && k !== 'edges')
  )
    fail('INVALID_GRAPH');
  const nodes = new Map<string, Node>();
  const shapes = new Map<string, Shape>();
  for (const n of graph.nodes) {
    if ((n?.type as string) === 'context')
      fail('UNSUPPORTED_NODE_TYPE context ' + n.id + '：请用画布记忆池重建节点和连线');
    if (
      !validGraphId(n?.id) ||
      Object.keys(n).some((k) => !['id', 'type', 'label', 'config'].includes(k)) ||
      (n.label !== undefined && typeof n.label !== 'string') ||
      nodes.has(n.id) ||
      !kinds.includes(n.type) ||
      !n.config ||
      typeof n.config !== 'object' ||
      Array.isArray(n.config)
    )
      fail('INVALID_NODE ' + n?.id);
    nodes.set(n.id, n);
    if (n.type === 'subgraph') validate(n.config.graph as Graph, describe, records, path + '/' + n.id, mode);
    try {
      const s = shape(n, describe);
      const known = allRecords(records);
      for (const ports of [s.inputs, s.outputs]) {
        if (!ports || typeof ports !== 'object' || Array.isArray(ports)) throw Error('INVALID_PORTS');
        for (const [k, v] of Object.entries(ports)) {
          if (
            !validGraphId(k) ||
            typeof v !== 'string' ||
            (!builtinTypes.includes(baseType(v)) && !Object.hasOwn(known, baseType(v)))
          )
            throw Error('INVALID_PORT ' + k);
        }
      }
      shapes.set(n.id, s);
      const constants = n.config.constants;
      if (constants !== undefined) {
        if (!constants || typeof constants !== 'object' || Array.isArray(constants))
          throw Error('INVALID_CONSTANTS');
        for (const [key, value] of Object.entries(constants)) {
          if (!Object.hasOwn(s.inputs, key)) throw Error('UNDECLARED_PORT ' + key);
          checkValue(key, s.inputs[key], value, records);
        }
      }
    } catch (e) {
      fail(n.id + ' ' + (e as Error).message);
    }
  }
  const starts = graph.nodes.filter((n) => n.type === 'start');
  if (starts.length > 1) fail('INVALID_ENDPOINTS');
  const connected = new Set<string>(),
    adj = new Map<string, string[]>(),
    indeg = new Map<string, number>();
  const feedback = new Set<string>(),
    controls = new Set<string>();
  const authorizations: MemoryEdge[] = [];
  for (const e of graph.edges) {
    if (e?.kind !== 'memory') continue;
    try {
      validateMemoryEdge(graph, e, authorizations);
    } catch (error) {
      fail((error as Error).message);
    }
    authorizations.push(e);
  }
  for (const e of executionEdges(graph)) {
    if (e && e.kind !== 'feedback' && e.when !== undefined && e.case !== undefined) fail('INVALID_EDGE');
    if (
      !e ||
      !['data', 'control', 'feedback'].includes(e.kind) ||
      Object.keys(e).some(
        (k) =>
          !['kind', 'from', 'to', 'when', 'case'].includes(k) &&
          !(e.kind === 'feedback' && ['map', 'limit', 'reviewConfirmation'].includes(k)),
      ) ||
      (e.kind === 'data' &&
        (!Array.isArray(e.from) || e.from.length !== 2 || !Array.isArray(e.to) || e.to.length !== 2))
    )
      fail('INVALID_EDGE');
    const a = source(e),
      b = target(e),
      from = nodes.get(a),
      to = nodes.get(b);
    if (!from || !to || from.type === 'end' || to.type === 'start') fail('INVALID_EDGE ' + a + ' ' + b);
    if (from?.type === 'note' || to?.type === 'note') fail('INVALID_NOTE_EDGE');
    if (from?.type === 'memory' || to?.type === 'memory') fail('INVALID_MEMORY_EDGE');
    const binary =
      from!.config.binary === true && (from!.type === 'condition' || from!.config.mode === 'judge');
    if (e.when !== undefined && (typeof e.when !== 'boolean' || (from!.type !== 'condition' && !binary)))
      fail('INVALID_BRANCH ' + a);
    if (
      e.kind !== 'feedback' &&
      e.case !== undefined &&
      (typeof e.case !== 'string' || !e.case || from!.type !== 'branch')
    )
      fail('INVALID_BRANCH ' + a);
    if (e.kind === 'control') {
      const key = JSON.stringify([a, b, e.when, e.case]);
      if (controls.has(key)) fail('DUPLICATE_EDGE ' + a + ' ' + b);
      controls.add(key);
    }
    const outputs = shapes.get(a)!.outputs,
      inputs = shapes.get(b)!.inputs;
    function check(out: string, input: string) {
      if (
        !Object.hasOwn(outputs, out) ||
        !Object.hasOwn(inputs, input) ||
        baseType(outputs[out]) !== baseType(inputs[input])
      )
        fail('INVALID_PORT ' + a + '.' + out + ' -> ' + b + '.' + input);
    }
    if (e.kind === 'feedback') {
      if ((from!.type !== 'condition' && !binary) || typeof e.when !== 'boolean' || feedback.has(a) || !e.map)
        fail('INVALID_FEEDBACK ' + a);
      if (e.limit !== undefined && (!Number.isSafeInteger(e.limit) || (e.limit as number) < 0))
        fail('INVALID_FEEDBACK ' + a);
      if (e.reviewConfirmation !== undefined) {
        const policy = e.reviewConfirmation;
        const upstream = (id: string, port: unknown) => {
          const matches = graph.edges.filter(x => x.kind === 'data' && x.to[0] === id && x.to[1] === port);
          return matches.length === 1 && matches[0].kind === 'data' ? matches[0].from : undefined;
        };
        const review = upstream(a, from!.config.passThrough);
        const owner = review && upstream(review[0], 'candidate');
        const design = upstream(b, 'design');
        if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
            Object.keys(policy).some(k => !['initial','additions','acceptRisk'].includes(k)) ||
            (policy.initial !== undefined && !['none','all','critical'].includes(policy.initial)) ||
            [policy.additions,policy.acceptRisk].some(x => x !== undefined && typeof x !== 'boolean') ||
            !binary || e.when || from!.config.mode !== 'judge' || to!.config.mode !== 'supervisor' ||
            !review || review[1] !== 'text' || nodes.get(review[0])?.config.stage !== 'review' ||
            owner?.[0] !== b || owner[1] !== 'text' || !design ||
            JSON.stringify(design) !== JSON.stringify(upstream(review[0], 'design')) ||
            Object.keys(e.map).length !== 1 || Object.values(e.map)[0] !== 'no' ||
            graph.edges.filter(x => x.kind === 'feedback' && x.to === b).length !== 1 ||
            loopBody(graph,e).size !== 3) fail('INVALID_REVIEW_BINDING ' + a);
      }
      feedback.add(a);
      for (const [input, out] of Object.entries(e.map)) check(out, input);
      if (binary)
        for (const key of Object.keys(e.map)) {
          const port = JSON.stringify([b, key]);
          if (connected.has(port)) fail('MULTIPLE_SOURCES ' + port);
          if (!inputs[key].endsWith('?') && !Object.hasOwn(to!.config.constants ?? {}, key))
            fail('FEEDBACK_INPUT ' + b + '.' + key);
          connected.add(port);
        }
    } else {
      adj.set(a, [...(adj.get(a) ?? []), b]);
      indeg.set(b, (indeg.get(b) ?? 0) + 1);
      if (e.kind === 'data') {
        check(e.from[1], e.to[1]);
        const key = JSON.stringify(e.to);
        if (connected.has(key)) fail('MULTIPLE_SOURCES ' + key);
        connected.add(key);
      }
    }
  }
  if (mode === 'run')
    for (const [id, s] of shapes)
      for (const [k, type] of Object.entries(nodes.get(id)!.config.disabled === true ? {} : s.inputs))
        if (
          !type.endsWith('?') &&
          !connected.has(JSON.stringify([id, k])) &&
          !Object.hasOwn((nodes.get(id)!.config.constants as Values) ?? {}, k)
        )
          fail('MISSING_REQUIRED_INPUT ' + id + '.' + k);
  const state = new Map<string, 1 | 2>();
  function visit(id: string) {
    const mark = state.get(id);
    if (mark === 1) fail('CYCLE ' + id);
    if (mark === 2) return;
    state.set(id, 1);
    for (const child of adj.get(id) ?? []) visit(child);
    state.set(id, 2);
  }
  for (const id of nodes.keys()) visit(id);
  const runnable = graph.nodes.filter((n) => n.type !== 'memory' && n.type !== 'note');
  const roots = runnable.filter((n) => !indeg.get(n.id));
  if (mode === 'run' && (!graph.nodes.length || !roots.length)) fail('INVALID_ENDPOINTS');
  const seen = new Set<string>();
  const stack = roots.map((n) => n.id);
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of adj.get(id) ?? []) stack.push(child);
  }
  if (mode === 'run') for (const { id } of runnable) if (!seen.has(id)) fail('UNREACHABLE ' + id);
  function reaches(start: string, goal: string) {
    const visited = new Set<string>(),
      queue = [start];
    while (queue.length) {
      const id = queue.pop()!;
      if (id === goal) return true;
      if (visited.has(id)) continue;
      visited.add(id);
      for (const child of adj.get(id) ?? []) queue.push(child);
    }
    return false;
  }
  const assigned = new Set<string>();
  for (const e of graph.edges)
    if (e.kind === 'feedback') {
      if (
        !reaches(e.to, e.from) ||
        e.to === e.from ||
        executionEdges(graph).some(
          (other) => other !== e && source(other) === e.from && other.when !== !e.when,
        )
      )
        fail('INVALID_FEEDBACK ' + e.from);
      const body = loopBody(graph, e);
      const exits = executionEdges(graph).filter(
        (other) => other.kind !== 'feedback' && source(other) === e.from && other.when === !e.when,
      );
      if (!exits.length) fail('INVALID_FEEDBACK ' + e.from + ' MISSING_EXIT');
      for (const id of body) {
        if (assigned.has(id)) fail('INVALID_FEEDBACK ' + id + ' OVERLAP');
        assigned.add(id);
      }
      for (const other of executionEdges(graph)) {
        if (other.kind === 'feedback' || !body.has(source(other)) || body.has(target(other))) continue;
        if (!exits.some((exit) => target(exit) === target(other)))
          fail('INVALID_FEEDBACK ' + e.from + ' UNGUARDED_EXIT ' + target(other));
      }
    }
  return graph;
}
