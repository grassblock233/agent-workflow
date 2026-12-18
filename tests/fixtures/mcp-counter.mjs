import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
function tool(name, description) {
  return {
    name,
    description: description ?? `${name} tool`,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
  };
}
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
    if (process.env.MCP_MARKER) appendFileSync(process.env.MCP_MARKER, 'initialize\n');
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'counter', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: [tool('echo', '回显文本'), tool('write_note', '记录一次外部写入')] } });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    if (process.env.MCP_COUNTER) appendFileSync(process.env.MCP_COUNTER, name + '\n');
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `called ${name}: ${params?.arguments?.text ?? ''}` }] } });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not found' } });
});
