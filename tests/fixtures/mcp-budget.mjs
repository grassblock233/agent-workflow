import readline from 'node:readline';

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

const hugeProperties = Object.fromEntries(
  Array.from({ length: 320 }, (_, index) => [
    'field_' + index,
    {
      type: 'string',
      description: '大字段 ' + index + '：' + 'x'.repeat(96),
    },
  ]),
);

const small = {
  name: 'small',
  description: '小型工具',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    additionalProperties: false,
  },
};

const huge = {
  name: 'huge',
  description: '超大 Schema 工具',
  inputSchema: {
    type: 'object',
    properties: hugeProperties,
    additionalProperties: false,
  },
};

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (method === undefined || method.startsWith('notifications/')) return;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'budget', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: [small, huge] } });
    return;
  }
  if (method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `called ${params?.name}: ${params?.arguments?.text ?? ''}` }],
      },
    });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not found' } });
});
