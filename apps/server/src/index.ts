import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config } from 'dotenv';
import { Service, diagnostics, DEFAULT_MAX_OUTPUT } from '@weave/core';
import { createHttp } from '@weave/http';

const root = fileURLToPath(new URL('../../../', import.meta.url));
config({ path: resolve(root, '.env'), quiet: true });
const env = process.env;
const number = (key: string, fallback: number) => {
  const value = Number(env[key] || fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw Error('无效配置 ' + key);
  return value;
};
const port = number('PORT', 3000);
const key = env.DEEPSEEK_API_KEY?.trim();
const logger = diagnostics(resolve(root, 'logs'), { known: key ? [key] : [] });
const service = new Service({
  templates: resolve(root, 'templates'),
  filename: env.WEAVE_DB || resolve(root, 'data/workflows.sqlite'),
  stateDir: env.WEAVE_STATE_DIR || resolve(root, 'data'),
  defaults: {
    key,
    provider: {
      name: 'DeepSeek',
      vendor: 'deepseek',
      baseURL: env.WEAVE_PROVIDER_URL || 'https://api.deepseek.com',
      protocol: env.WEAVE_PROTOCOL === 'responses' ? 'responses' : 'chat',
    },
    model: {
      name: '默认模型',
      providerId: 'default',
      id: env.DEEPSEEK_MODEL || 'deepseek-flash',
      window: number('WEAVE_MODEL_WINDOW', 128000),
      maxOutput: number('WEAVE_OUTPUT_LIMIT', DEFAULT_MAX_OUTPUT),
      tools: true,
    },
  },
  log: (event, fields) => logger('INFO', event, fields),
  active: number('WEAVE_ACTIVE_RUNS', 4),
  nodes: number('WEAVE_COMPUTE_NODES', 8),
  models: number('WEAVE_MODEL_REQUESTS', 4),
});
const app = createHttp(service);
const http = createServer(app);
const production = process.argv.includes('--production');
const vite = production
  ? null
  : await import('vite').then((v) =>
      v.createServer({
        root: resolve(root, 'apps/web'),
        configFile: resolve(root, 'vite.config.ts'),
        server: { middlewareMode: true, hmr: { server: http } },
        appType: 'spa',
      }),
    );
if (vite) app.use(vite.middlewares);
else {
  app.use(express.static(resolve(root, 'dist')));
  app.get('/{*path}', (_, res) => res.sendFile(resolve(root, 'dist/index.html')));
}
service.recover();
http.listen(port, '127.0.0.1', () => console.log('Weave http://127.0.0.1:' + port));
let stopping = false;
async function close() {
  if (stopping) return;
  stopping = true;
  http.close();
  await vite?.close();
  await service.close();
  http.closeAllConnections();
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
