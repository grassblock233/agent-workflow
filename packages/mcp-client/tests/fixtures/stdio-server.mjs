import readline from 'node:readline';

const profile = process.env.MCP_MOCK_PROFILE ?? 'normal';
let listCalls = 0;
let initialized = false;

function tool(name, extra = {}) {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    ...extra,
  };
}

const baseTools = [
  tool('echo'),
  tool('fail_env'),
  tool('fail_business'),
  tool('rpc_error'),
  tool('slow'),
  tool('drop'),
  tool('big_result'),
  tool('image'),
  tool('audio'),
  tool('blob'),
  tool('structured_dup'),
];

function deepSchema(depth) {
  let schema = { type: 'object', properties: {} };
  let current = schema;
  for (let i = 0; i < depth; i += 1) {
    const next = { type: 'object', properties: {} };
    current.properties = { child: next };
    current = next;
  }
  return { type: 'object', properties: { root: schema } };
}

function listResponse(cursor) {
  if (profile === 'pagination') {
    if (!cursor) return { tools: baseTools.slice(0, 3), nextCursor: 'cursor-2' };
    if (cursor === 'cursor-2') return { tools: baseTools.slice(3) };
    return { tools: [tool('should-not-appear')] };
  }
  if (profile === 'dup-cursor') {
    return { tools: [tool(`cursor-tool-${cursor ?? 'first'}`)], nextCursor: 'same' };
  }
  if (profile === 'page-limit') {
    listCalls += 1;
    return { tools: [tool(`page-tool-${listCalls}`)], nextCursor: `cursor-${listCalls + 1}` };
  }
  if (profile === 'many') {
    return { tools: Array.from({ length: 20 }, (_, index) => tool(`t${index}`)) };
  }
  if (profile === 'dup-tools') {
    return { tools: [tool('echo'), tool('echo'), tool('unique')] };
  }
  if (profile === 'bad-schema') {
    return {
      tools: [
        tool('valid'),
        { name: 'external-ref', description: 'x', inputSchema: { type: 'object', properties: { a: { $ref: 'https://example.com/schema.json' } } } },
        { name: 'cycle-ref', description: 'x', inputSchema: { type: 'object', properties: { a: { $ref: '#/$defs/a' } }, $defs: { a: { $ref: '#/$defs/a' } } } },
        { name: 'deep-schema', description: 'x', inputSchema: deepSchema(40) },
        { name: 'huge-schema', description: 'x', inputSchema: { type: 'object', properties: { big: { type: 'string', description: 'x'.repeat(70 * 1024) } } } },
        { name: 'unknown-keyword', description: 'x', inputSchema: { type: 'object', properties: {}, futureConstraint: true } },
      ],
    };
  }
  if (profile === 'collide') {
    const other = process.env.MCP_COLLIDE_NAME ?? 'load_tools_other';
    return { tools: [tool('load_tools'), tool(other), tool('echo')] };
  }
  if (profile === 'names') {
    return { tools: [tool('bad name!'), tool('load_tools'), tool('echo'), tool('x'.repeat(80))] };
  }
  return { tools: baseTools };
}

function resultFor(name, args) {
  if (name === 'echo') {
    const result = { content: [{ type: 'text', text: typeof args.text === 'string' ? args.text : 'ok' }] };
    if (args.structured !== undefined) result.structuredContent = args.structured;
    return result;
  }
  if (name === 'fail_env') {
    return { content: [{ type: 'text', text: `secret=${process.env.MCP_SECRET ?? ''}` }], isError: true };
  }
  if (name === 'fail_business') {
    return { content: [{ type: 'text', text: 'business failed' }], isError: true };
  }
  if (name === 'big_result') {
    return { content: [{ type: 'text', text: 'x'.repeat(2000) }] };
  }
  if (name === 'image') {
    return { content: [{ type: 'image', data: Buffer.from('fake-image').toString('base64'), mimeType: 'image/png' }] };
  }
  if (name === 'audio') {
    return { content: [{ type: 'audio', data: Buffer.from('fake-audio').toString('base64'), mimeType: 'audio/wav' }] };
  }
  if (name === 'blob') {
    return { content: [{ type: 'resource', resource: { uri: 'file:///x.bin', blob: Buffer.from('fake-blob').toString('base64'), mimeType: 'application/octet-stream' } }] };
  }
  if (name === 'structured_dup') {
    const structured = { answer: 42, nested: { ok: true } };
    return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
  }
  return { content: [{ type: 'text', text: `called ${name}` }] };
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function errorResponse(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function handle(message) {
  const { id, method, params } = message;
  if (method === undefined) return;
  if (method.startsWith('notifications/')) return;
  if (method === 'initialize') {
    if (profile === 'slow-init') {
      setTimeout(() => send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-stdio', version: '1.0.0' } } }), 250);
      return;
    }
    initialized = true;
    send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-stdio', version: '1.0.0' } } });
    if (profile === 'stderr') {
      const secret = process.env.MCP_SECRET ?? '';
      for (let i = 0; i < 400; i += 1) process.stderr.write(`noise ${i} ${secret}\n`);
      process.stderr.write('x'.repeat(20000));
      process.stderr.write(`\nfinal ${secret}\n`);
    }
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    if (!initialized) return errorResponse(id, -32602, 'not initialized');
    if (profile === 'slow-list') {
      setTimeout(() => send({ jsonrpc: '2.0', id, result: listResponse(params?.cursor) }), 250);
      return;
    }
    send({ jsonrpc: '2.0', id, result: listResponse(params?.cursor) });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (profile === 'drop-call' || name === 'drop') return;
    if (profile === 'exit-after-call') {
      process.exit(0);
      return;
    }
    if (profile === 'drop-after-call' && name === 'echo') return;
    if (name === 'slow') {
      setTimeout(() => send({ jsonrpc: '2.0', id, result: resultFor('echo', { text: 'slow done' }) }), Number(args.ms ?? 500));
      return;
    }
    if (name === 'rpc_error') return errorResponse(id, -32602, 'bad params');
    send({ jsonrpc: '2.0', id, result: resultFor(name, args) });
    return;
  }
  errorResponse(id, -32601, 'method not found');
}

if (profile === 'exit-init') process.exit(1);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() === '') return;
  try {
    const message = JSON.parse(line);
    if (Array.isArray(message)) for (const item of message) handle(item);
    else handle(message);
  } catch {
    // Ignore malformed lines.
  }
});
