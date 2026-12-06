import express from 'express';
import { resolve } from 'node:path';
import { loadConfig, projectRoot } from './config.ts';
import { createDeepSeekClient } from './infrastructure/deepseek.ts';
import { Service } from './application/run-service.ts';
import { Records } from './infrastructure/storage.ts';
import { workspaceDirectories } from './infrastructure/workspace-directories.ts';
import { createApp } from './app.ts';
import {DiagnosticLog} from './infrastructure/diagnostic-log.ts';
const {
  port,
  dataPath
} = loadConfig();
const diagnostics = new DiagnosticLog(dataPath, [process.env.DEEPSEEK_API_KEY ?? '']);
// Monitor observes fatal exceptions without replacing Node's default stderr/exit behavior.
process.on('uncaughtExceptionMonitor', error => diagnostics.write({time: new Date().toISOString(),
  correlationId: `process:${Date.now()}`, kind: 'uncaught-exception', error: {
    name: error.name, message: error.message, stack: error.stack
  }}));
const client = createDeepSeekClient({
  endpoint: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/chat/completions',
  apiKey: process.env.DEEPSEEK_API_KEY ?? '',
  model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash',
  maxTokens: process.env.MODEL_MAX_TOKENS ? Number(process.env.MODEL_MAX_TOKENS) : undefined,
  diagnosticLog: diagnostics
});
const records = new Records(dataPath, (runId, entry) => console.log('[WEAVE]', JSON.stringify({runId, ...entry})));
const service = new Service(records, request => {
  if (!process.env.DEEPSEEK_API_KEY) throw new Error('缺少 DEEPSEEK_API_KEY');
  return client({
    ...request,
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(Number(process.env.MODEL_TIMEOUT_MS) || 300000)])
  });
}, undefined, diagnostics);
const app = createApp(service, workspaceDirectories(), diagnostics);
if (process.argv.includes('--production')) {
  app.use(express.static(resolve(projectRoot, 'dist')));
  app.get('/{*path}', (_q, r) => r.sendFile(resolve(projectRoot, 'dist/index.html')));
} else {
  const {
    createServer
  } = await import('vite');
  app.use((await createServer({
    root: projectRoot,
    server: {
      middlewareMode: true
    },
    appType: 'spa'
  })).middlewares);
}
app.listen(port, '127.0.0.1', () => {
  service.recover();
  console.log(`织序 / WEAVE: http://127.0.0.1:${port}`);
});
