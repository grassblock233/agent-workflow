import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import { diagnostics, DEFAULT_MAX_OUTPUT, DEFAULT_MODEL_WINDOW } from '@weave/core';
import { startServer } from './factory';

const root = fileURLToPath(new URL('../../../', import.meta.url));
config({ path: resolve(root, '.env'), quiet: true });
const env = process.env;
const number = (key: string, fallback: number) => {
  const value = Number(env[key] || fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw Error('无效配置 ' + key);
  return value;
};
const modelId = env.DEEPSEEK_MODEL || 'deepseek-flash';
const baseURL = env.WEAVE_PROVIDER_URL || 'https://api.deepseek.com';
const useFlashDefaults = modelId === 'deepseek-flash' && new URL(baseURL).origin === 'https://api.deepseek.com';
const modelWindow = number('WEAVE_MODEL_WINDOW', useFlashDefaults ? DEFAULT_MODEL_WINDOW : 128_000);
const port = number('PORT', 3000);
const key = env.DEEPSEEK_API_KEY?.trim();
const logger = diagnostics(resolve(root, 'logs'), { known: key ? [key] : [] });
const production = process.argv.includes('--production');
const server = await startServer({
  templates: resolve(root, 'templates'),
  database: env.WEAVE_DB || resolve(root, 'data/workflows.sqlite'),
  stateDir: env.WEAVE_STATE_DIR || resolve(root, 'data'),
  defaults: {
    key,
    provider: {
      name: 'DeepSeek',
      vendor: 'deepseek',
      baseURL,
      protocol: env.WEAVE_PROTOCOL === 'responses' ? 'responses' : 'chat',
    },
    model: {
      name: '默认模型',
      providerId: 'default',
      id: modelId,
      window: modelWindow,
      maxOutput: number(
        'WEAVE_OUTPUT_LIMIT',
        useFlashDefaults && modelWindow >= DEFAULT_MODEL_WINDOW ? DEFAULT_MAX_OUTPUT : 65_536,
      ),
      tools: true,
    },
  },
  log: (event, fields) => logger('INFO', event, fields),
  limits: {
    active: number('WEAVE_ACTIVE_RUNS', 4),
    nodes: number('WEAVE_COMPUTE_NODES', 8),
    models: number('WEAVE_MODEL_REQUESTS', 4),
  },
  listen: { host: '127.0.0.1', port },
  web: production
    ? { static: resolve(root, 'dist') }
    : {
        mount: async (app, http) => {
          const vite = await import('vite').then((v) =>
            v.createServer({
              root: resolve(root, 'apps/web'),
              configFile: resolve(root, 'vite.config.ts'),
              server: { middlewareMode: true, hmr: { server: http } },
              appType: 'spa',
            }),
          );
          app.use(vite.middlewares);
          return () => vite.close();
        },
      },
  auth: 'web',
});
console.log('Weave ' + server.address);
const close = () => {
  void server.close().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
};
process.on('SIGINT', close);
process.on('SIGTERM', close);
