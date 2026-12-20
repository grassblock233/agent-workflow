import {
  binaryShape,
  checkValues,
  json,
  validGraphId,
  validate,
  type Edge,
  type Graph,
  type Node,
  type Ports,
  type Values,
} from './graph';

export function portTypes(value: unknown): Ports {
  if (!Array.isArray(value)) return (value as Ports) ?? {};
  // A draft may have a temporarily blank label while the user edits it.
  return Object.fromEntries(
    value.filter((p) => validGraphId(p?.id)).map((p) => [p.id, p.required === false ? 'String?' : 'String']),
  );
}

export type TextPort = {
  id: string;
  label: string;
  description?: string;
  required?: boolean;
  default?: string;
};
export type TextGraph = {
  nodes: (Node & {
    type:
      | 'constant'
      | 'input'
      | 'start'
      | 'end'
      | 'concat'
      | 'template'
      | 'module'
      | 'call'
      | 'tool'
      | 'condition'
      | 'agent'
      | 'merge'
      | 'memory'
      | 'note'
      | 'confirm'
      | 'question'
      | 'wait';
  })[];
  edges: ({ id: string } & (
    | Extract<Edge, {kind:'memory'}>
    | { kind: 'data'; from: [string, string]; to: [string, string] }
    | { kind: 'control'; from: string; to: string; branch?: 'yes' | 'no' }
    | { kind: 'feedback'; from: [string, 'yes' | 'no']; to: [string, string]; limit?: number }
  ))[];
};
export type TextParameter = {
  type: 'string' | 'boolean' | 'number' | 'json';
  optional?: boolean;
  accepts?: (value: unknown) => boolean;
};
export type TextBindings = {
  workflows?: ReadonlyMap<string, TextGraph>;
  tools?: ReadonlyMap<string, Record<string, TextParameter>>;
};

function fields(value: unknown, allowed: string[], path: string): asserts value is Values {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(path + ' INVALID_OBJECT');
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw Error(path + ' INVALID_FIELD ' + key);
}
function ports(list: unknown, path: string) {
  if (!Array.isArray(list)) throw Error(path + ' INVALID_PORTS');
  const types: Ports = {},
    defaults: Record<string, string> = {};
  const names = new Set<string>();
  for (const p of list) {
    fields(p, ['id', 'label', 'required', 'description', 'default'], path);
    if (
      !validGraphId(p.id) ||
      Object.hasOwn(types, p.id) ||
      typeof p.label !== 'string' ||
      !p.label.trim() ||
      names.has(p.label.trim().normalize('NFC')) ||
      (p.required !== undefined && typeof p.required !== 'boolean') ||
      (p.description !== undefined && typeof p.description !== 'string') ||
      (p.default !== undefined && typeof p.default !== 'string')
    )
      throw Error(path + ' INVALID_PORT ' + p.id);
    names.add(p.label.trim().normalize('NFC'));
    types[p.id] = p.required === false ? 'String?' : 'String';
    if (p.default !== undefined) defaults[p.id] = p.default;
  }
  return { types, defaults };
}

function parameter(spec: TextParameter, value: unknown, edge: boolean, path: string) {
  try {
    if (edge && spec.type !== 'string') {
      if (typeof value !== 'string' || (spec.type === 'boolean' && value !== 'true' && value !== 'false'))
        throw Error();
      value = JSON.parse(value);
    }
    json(value);
    if ((spec.type !== 'json' && typeof value !== spec.type) || (spec.accepts && !spec.accepts(value)))
      throw Error();
    return value;
  } catch {
    throw Error(path + ' INVALID_PARAMETER');
  }
}

// Only explicitly registered standalone tools can contribute ports.
export function textTool(node: Node, bindings: TextBindings, path: string, draft = false) {
  fields(node.config, ['name', 'params'], path);
  const { name, params } = node.config;
  const schema = typeof name === 'string' && bindings.tools?.get(name);
  if (!schema) throw Error(path + ' UNKNOWN_TOOL');
  fields(params, Object.keys(schema), path);
  const inputs: Ports = {},
    literals: Values = {};
  for (const [key, spec] of Object.entries(schema)) {
    const at = path + '.' + key;
    if (!validGraphId(key)) throw Error(at + ' INVALID_PARAMETER');
    if (!Object.hasOwn(params, key)) {
      if (!draft && !spec.optional) throw Error(at + ' MISSING_PARAMETER');
      continue;
    }
    const binding = params[key];
    fields(binding, ['source', 'value'], at);
    if (binding.source === 'edge' && !Object.hasOwn(binding, 'value'))
      inputs[key] = spec.optional ? 'String?' : 'String';
    else if (binding.source === 'literal') {
      // An unfinished file path must not block wiring the other parameters.
      if (draft && key === 'path' && spec.type === 'string' && binding.value === '' &&
          (name === 'write_file' || name === 'read_file')) continue;
      literals[key] = parameter(spec, binding.value, false, at);
    }
    else throw Error(at + ' INVALID_BINDING');
  }
  return {
    name,
    inputs,
    args(input: Values) {
      const args = structuredClone(literals);
      for (const [key, value] of Object.entries(input))
        args[key] = parameter(schema[key], value, true, path + '.' + key);
      return args;
    },
  };
}

export const placeholder = /\{\{\s*([\p{L}\p{N}_:.-]+)(\?)?\s*\}\}/gu;

export function discussionPorts(c: Values): {inputs:Ports;outputs:Ports} {
  const inputs: Ports = c.name==='review-panel'?{material:'String',criteria:'String?'}:
    c.preset==='requirement'?{brief:'String',feedback:'String?'}:{topic:'String',material:'String?'};
  return {inputs,outputs:{text:'String'}};
}

export function textShape(node: Node, bindings: TextBindings, path = node.id, draft = false) {
  const inputs: Ports = {};
  switch (node.type) {
    case 'module': return discussionPorts(node.config);
    case 'note':
      fields(node.config, ['text'], path);
      if (node.config.text !== undefined && typeof node.config.text !== 'string') throw Error(path+' INVALID_NOTE');
      return {inputs, outputs:{} as Ports};
    case 'question':
    case 'confirm':
      if (!draft && (typeof node.config.question!=='string'||!node.config.question.trim())) throw Error(path+' INVALID_QUESTION');
      return {inputs, outputs:{answer:'String'} as Ports};
    case 'constant':
    case 'input':
      fields(node.config, ['value','description'], path);
      if (node.config.description !== undefined && typeof node.config.description !== 'string') throw Error(path+' INVALID_DESCRIPTION');
      if (typeof node.config.value !== 'string') throw Error(path + ' INVALID_INPUT value');
      return { inputs, outputs: { value: 'String' } as Ports };
    case 'template': {
      fields(node.config, ['template'], path);
      if (typeof node.config.template !== 'string') throw Error(path + ' INVALID_TEMPLATE');
      for (const [, key, opt] of node.config.template.matchAll(placeholder)) {
        if (!validGraphId(key)) throw Error(path + ' INVALID_PORT ' + key);
        if (!opt || !Object.hasOwn(inputs, key)) inputs[key] = opt ? 'String?' : 'String';
      }
      break;
    }
    case 'agent':
      if (node.config.mode !== 'judge') return {inputs: node.config.inputs as Ports,outputs:{text:'String'}};
      return binaryShape(node.config.inputs as Ports, node.config.passThrough);
    case 'merge':
      return { inputs: node.config.inputs as Ports, outputs: { text: 'String' } };
    case 'wait':
      return { inputs: node.config.inputs as Ports, outputs: node.config.inputs as Ports };
    case 'concat':
      if (node.config.separator !== undefined && typeof node.config.separator !== 'string')
        throw Error(path + ' INVALID_SEPARATOR');
      return { inputs: node.config.inputs as Ports, outputs: { text: 'String' } };
    case 'tool':
      return { inputs: textTool(node, bindings, path, draft).inputs, outputs: { text: 'String' } };
    default:
      throw Error(path + ' UNSUPPORTED_TEXT_NODE ' + node.type);
  }
  return { inputs, outputs: { text: 'String' } };
}

/** Resolve definitions before scheduling. Child defaults are overridden only by present edge values. */
export function prepareTextGraph(
  definition: TextGraph,
  bindings: TextBindings = {},
  mode: 'run' | 'draft' = 'run',
) {
  const draft = mode === 'draft';
  const stack = new Set<TextGraph>();
  function compile(
    source: TextGraph,
    path: string,
    composite = false,
  ): { graph: Graph; input: Record<string, string> } {
    if (stack.has(source)) throw Error(path + ' RECURSIVE_CALL');
    if (!composite) json(source);
    stack.add(source);
    fields(source, ['nodes', 'edges'], path);
    if (!Array.isArray(source.nodes) || !Array.isArray(source.edges)) throw Error(path + ' INVALID_GRAPH');
    const nodeIds = new Set<string>();
    let input: Record<string, string> = {};
    let starts = 0,
      ends = 0;
    const nodes = source.nodes.map((node): Node => {
      fields(node, ['type', 'config', 'label', 'id'], path);
      const at = path + '/' + node.id;
      if (!validGraphId(node.id) || nodeIds.has(node.id)) throw Error(at + ' INVALID_NODE');
      nodeIds.add(node.id);
      const c = node.config;
      switch (node.type) {
        case 'start': {
          fields(c, ['outputs'], at);
          const { types, defaults } = ports(c.outputs, at);
          input = defaults;
          starts++;
          if (!draft && path === 'root') {
            try {
              checkValues(types, input, false);
            } catch (e) {
              throw Error(at + ' ' + (e as Error).message);
            }
          }
          return { ...node, config: { outputs: types } };
        }
        case 'agent': {
          if (c.mode === 'summary') {
            fields(c,['mode','ownerNodeId','inputs'],at);
            const owner=source.nodes.find(n=>n.id===c.ownerNodeId);
            if(!owner || owner.type!=='agent'||owner.config.mode!=='supervisor')
              throw Error(at+' INVALID_OWNER');
            const {types,defaults}=ports(c.inputs,at);
            return {...node,config:{...structuredClone(c),inputs:types,materials:c.inputs,constants:defaults}};
          }
          if (c.mode === 'normal' || c.mode==='supervisor') {
            const supervisor=c.mode==='supervisor';
            fields(c, ['mode','template','inputs','task','prompt','model','followRole',...(supervisor?
              ['confirm','members','concurrency','wakes','keepContext','participants','models']:['definition','tools','stage','keepContext'])], at);
            if(supervisor){
              if(!c.template || c.keepContext===false || (c.keepContext!==undefined && c.keepContext!==true)
                || (c.confirm!==undefined && typeof c.confirm!=='boolean')) throw Error(at+' INVALID_SUPERVISOR');
              for(const k of ['members','concurrency','wakes']) if(c[k]!==undefined &&
                (!Number.isSafeInteger(c[k])||Number(c[k])<(k==='wakes'?0:1)))throw Error(at+' INVALID_LIMIT '+k);
              for(const k of ['participants','models'])if(c[k]!==undefined&&(!Array.isArray(c[k])||
                c[k].some(v=>typeof v!=='string'||!v.trim()))) throw Error(at+' INVALID_GRANT '+k);
            }
            if (!supervisor && c.keepContext !== undefined &&
                (typeof c.keepContext !== 'boolean' || (c.stage && c.keepContext)))
              throw Error(at+' INVALID_CONTEXT');
            if (c.definition && ['inputs','outputs','graphEdit'].some(key=>Object.hasOwn(c.definition!,key)))
              throw Error(at+' INVALID_AGENT');
            if(c.stage!==undefined && c.stage!=='integration'&&c.stage!=='review')throw Error(at+' INVALID_STAGE');
            if (Boolean(c.template) === Boolean(c.definition) ||
                (c.template !== undefined && (typeof c.template !== 'string' || !c.template.trim())) ||
                (c.followRole !== undefined && typeof c.followRole !== 'boolean') ||
                (c.followRole && c.model !== undefined) ||
                ['task','prompt','model'].some(k => c[k] !== undefined && (typeof c[k] !== 'string' || !c[k].trim())))
              throw Error(at + ' INVALID_AGENT');
            const {types,defaults} = ports(c.inputs,at);
            if (supervisor && !Object.values(types).includes('String'))
              throw Error(at + ' MISSING_REQUIRED_INPUT');
            return {...node,config:{...structuredClone(c),inputs:types,materials:c.inputs,constants:defaults}};
          }
          fields(c, ['mode', 'inputs', 'question', 'passThrough', 'model', 'retries'], at);
          if (
            c.mode !== 'judge' ||
            typeof c.question !== 'string' ||
            !c.question.trim() ||
            (c.model !== undefined && (typeof c.model !== 'string' || !c.model.trim())) ||
            (c.retries !== undefined &&
              (!Number.isSafeInteger(c.retries) || Number(c.retries) < 0 || Number(c.retries) > 3))
          )
            throw Error(at + ' INVALID_JUDGE');
          const { types, defaults } = ports(c.inputs, at);
          const keys = Object.keys(types);
          const passThrough = c.passThrough ?? (keys.length === 1 ? keys[0] : undefined);
          return { ...node, config: { ...c, inputs: types, constants: defaults, passThrough, binary: true } };
        }
        case 'condition': {
          fields(c, ['inputs', 'predicate', 'passThrough'], at);
          const { types, defaults } = ports(c.inputs, at);
          const keys = Object.keys(types);
          const passThrough = c.passThrough ?? (keys.length === 1 ? keys[0] : undefined);
          fields(c.predicate, ['input', 'op', 'value'], at);
          const { input: name, op, value } = c.predicate;
          if (
            typeof name !== 'string' ||
            !Object.hasOwn(types, name) ||
            !['empty', 'nonempty', 'exists', 'eq', 'ne', 'contains'].includes(String(op)) ||
            (['eq', 'ne', 'contains'].includes(String(op)) ? typeof value !== 'string' : value !== undefined)
          )
            throw Error(at + ' INVALID_PREDICATE');
          const predicate =
            op === 'empty'
              ? { op: 'eq', input: name, value: '' }
              : op === 'nonempty'
                ? {
                    op: 'and',
                    args: [
                      { op: 'exists', input: name },
                      { op: 'ne', input: name, value: '' },
                    ],
                  }
                : structuredClone(c.predicate);
          return {
            ...node,
            config: { inputs: types, constants: defaults, passThrough, predicate, binary: true },
          };
        }
        case 'merge':
        case 'wait': {
          fields(c, ['inputs'], at);
          const { types, defaults } = ports(c.inputs, at);
          if (!Object.keys(types).length || (node.type === 'merge' && Object.keys(defaults).length))
            throw Error(at + ' INVALID_INPUTS');
          if (node.type === 'merge') for (const k in types) types[k] = 'String?';
          return { ...node, config: { inputs: types, constants: defaults, textJoin: true } };
        }
        case 'end':
        case 'concat': {
          fields(c, node.type === 'end' ? ['inputs'] : ['inputs', 'separator'], at);
          const { types, defaults } = ports(c.inputs, at);
          if (node.type === 'end') ends++;
          return {
            ...node,
            config: {
              ...c,
              inputs: types,
              constants: defaults,
              ...(node.type === 'concat' ? { order: (c.inputs as TextPort[]).map((p) => p.id) } : {}),
            },
          };
        }
        case 'module':
        case 'call': {
          if (node.type==='module' && c.kind==='atomic') {
            fields(c,['kind','name','preset','host','participants','members','rounds','minSpeakers','maxTopics','speechRule','arbitration','model','followRole','participantModels','participantFollowRoles'],at);
            if (!['group-chat','review-panel'].includes(String(c.name)) ||
                (c.preset!==undefined && !(c.name==='group-chat' && c.preset==='requirement')) ||
                (c.speechRule!==undefined && c.speechRule!=='host') ||
                (c.arbitration!==undefined && c.arbitration!==true)) throw Error(at+' INVALID_DISCUSSION');
            const host=c.host??(c.preset==='requirement'?'analyst':c.name==='review-panel'?'requirements-reviewer':'facilitator');
            const participants=c.participants??[];
            if (typeof host!=='string'||!host.trim()||!Array.isArray(participants)||participants.some(p=>typeof p!=='string'||!p.trim())) throw Error(at+' INVALID_ROLE');
            if (c.participantModels!==undefined) fields(c.participantModels,participants,at);
            const follows=c.participantFollowRoles??[];
            if((c.followRole!==undefined && typeof c.followRole!=='boolean') || (c.followRole && c.model!==undefined)
              || !Array.isArray(follows) || follows.some(id=>!participants.includes(id) || Object.hasOwn(c.participantModels??{},id)))
              throw Error(at+' INVALID_MODEL');
            for (const model of [c.model,...Object.values(c.participantModels??{})])
              if (model!==undefined && (typeof model!=='string'||!model.trim())) throw Error(at+' INVALID_MODEL');
            const minSpeakers=c.minSpeakers??(c.preset==='requirement'||c.name==='review-panel'?2:1);
            for(const n of [minSpeakers,c.members??8,c.rounds??12,c.maxTopics??20])
              if(!Number.isSafeInteger(n)||Number(n)<1) throw Error(at+' INVALID_LIMIT');
            if(Number(c.members??8)<Number(minSpeakers)||Number(c.rounds??12)<Number(minSpeakers)) throw Error(at+' INSUFFICIENT_PARTICIPATION');
            return {...node,config:{...structuredClone(c),host,minSpeakers}};
          }
          const inline = node.type === 'module';
          fields(c, inline ? ['kind', 'graph', 'layout', 'sourceId'] : ['workflowId'], at);
          if (
            inline &&
            (c.kind !== 'composite' || (c.sourceId !== undefined && typeof c.sourceId !== 'string'))
          )
            throw Error(at + ' INVALID_MODULE');
          const target = inline
            ? (c.graph as TextGraph)
            : typeof c.workflowId === 'string' && bindings.workflows?.get(c.workflowId);
          if (!target) throw Error(at + ' MISSING_GRAPH');
          const child = compile(target, at, inline);
          return { ...node, type: 'subgraph', config: { graph: child.graph, constants: child.input } };
        }
        case 'memory':
        case 'note':
        case 'question':
        case 'confirm':
        case 'tool':
        case 'constant':
        case 'input':
        case 'template':
          return structuredClone(node);
        default:
          throw Error(at + ' UNSUPPORTED_TEXT_NODE');
      }
    });
    if (starts > 1 || ends > 1 || (!draft && (ends !== 1 || (composite && starts !== 1))))
      throw Error(path + ' INVALID_ENDPOINTS');
    const ids = new Set<string>();
    const edges = source.edges.map((edge): Edge => {
      fields(
        edge,
        [
          'id',
          'kind',
          'from',
          'to',
          ...(edge?.kind === 'control' ? ['branch'] : edge?.kind === 'feedback' ? ['limit'] : []),
        ],
        path,
      );
      const { id, ...rest } = edge;
      const endpoint = (v: unknown) =>
        Array.isArray(v) && v.length === 2 && validGraphId(v[0]) && validGraphId(v[1]);
      if (
        !validGraphId(id) ||
        ids.has(id) ||
        !(rest.kind === 'control'
          ? validGraphId(rest.from) && validGraphId(rest.to)
          : (rest.kind === 'data' || rest.kind === 'memory' || rest.kind === 'feedback') && endpoint(rest.from) && endpoint(rest.to))
      )
        throw Error(path + ' INVALID_EDGE ' + id);
      const from = rest.kind === 'control' ? rest.from : rest.from[0];
      const to = rest.kind === 'control' ? rest.to : rest.to[0];
      if (!nodeIds.has(from) || !nodeIds.has(to))
        throw Error(path + ' INVALID_EDGE ' + id + ' ' + from + ' -> ' + to);
      ids.add(id);
      if (rest.kind === 'memory') return structuredClone(rest);
      const binary = nodes.find((n) => n.id === from)?.config.binary === true;
      const branch = rest.kind === 'control' ? rest.branch : rest.from[1];
      if (binary) {
        if (branch !== 'yes' && branch !== 'no') throw Error(path + ' INVALID_BRANCH ' + id);
        const when = branch === 'yes';
        if (rest.kind === 'feedback')
          return { kind: 'feedback', from, to, when, map: { [rest.to[1]]: branch }, limit: rest.limit ?? 3 };
        if (rest.kind === 'control') return { kind: 'control', from, to, when };
        return { ...structuredClone(rest), when };
      }
      if (rest.kind === 'feedback' || (rest.kind === 'control' && rest.branch !== undefined))
        throw Error(path + ' INVALID_BRANCH ' + id);
      return structuredClone(rest);
    });
    if(!draft) {
      const owners=new Set<unknown>();
      for(const n of nodes.filter(n=>n.config.mode==='summary')){
        const reaches=new Set([String(n.config.ownerNodeId)]);
        for(let i=0;i<nodes.length;i++) for(const edge of edges){
          if(edge.kind==='data' && reaches.has(edge.from[0]))reaches.add(edge.to[0]);
        }
        if(owners.has(n.config.ownerNodeId)||!reaches.has(n.id))throw Error(path+'/'+n.id+' INVALID_OWNER');
        owners.add(n.config.ownerNodeId);
      }
    }
    stack.delete(source);
    return { graph: { nodes, edges }, input };
  }

  const result = compile(definition, 'root');
  validate(
    result.graph,
    (n) => ({ version: 1, ports: () => textShape(n, bindings, n.id, draft) }),
    {},
    'root',
    mode,
  );
  return result;
}

export function textParameters(name: string, schema: Record<string, unknown>) {
  const parameters: Record<string, TextParameter> = {};
  for (const [key, value] of Object.entries(
    schema.properties as Record<string, { type: string; minLength?: number }>,
  )) {
    parameters[key] = {
      type:
        value.type === 'integer'
          ? 'number'
          : value.type === 'string' || value.type === 'boolean' || value.type === 'number'
            ? value.type
            : 'json',
      optional: !((schema.required ?? []) as string[]).includes(key),
      accepts: (v) =>
        !(key === 'background' && name === 'shell' && v === true) &&
        (value.type !== 'integer' || Number.isInteger(v)) &&
        (typeof v !== 'string' || v.length >= (value.minLength ?? 0)),
    };
  }
  return parameters;
}
