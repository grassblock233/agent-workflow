import express from 'express';
import { resolve } from 'node:path';
import { loadConfig, modelOutputBudget, projectRoot } from './config.ts';
import { createDeepSeekClient } from './infrastructure/deepseek.ts';
import { Service } from './application/run-service.ts';
import { Records } from './infrastructure/storage.ts';
import { workspaceDirectories } from './infrastructure/workspace-directories.ts';
import { createApp } from './app.ts';
import {DiagnosticLog, logError} from './infrastructure/diagnostic-log.ts';

let diagnostics: DiagnosticLog | undefined;
let listening = false;
const secrets = () => [process.env.DEEPSEEK_API_KEY ?? ''];
process.on('uncaughtExceptionMonitor', error => {
  const fallbackPath = process.env.DATA_PATH === ':memory:' ? ':memory:' : resolve(projectRoot, process.env.DATA_PATH || 'data/weave.sqlite');
  (diagnostics ??= new DiagnosticLog(fallbackPath, secrets())).write(
    'FATAL', listening ? '未捕获异常，服务即将退出' : '服务启动失败',
    {correlationId: crypto.randomUUID()}, logError(error));
});
const {
  port,
  dataPath
} = loadConfig();
const log = diagnostics = new DiagnosticLog(dataPath, secrets());
const maxOutputTokens = modelOutputBudget();
const client = createDeepSeekClient({
  endpoint: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/chat/completions',
  apiKey: process.env.DEEPSEEK_API_KEY ?? '',
  model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash',
  maxTokens: process.env.MODEL_MAX_TOKENS === undefined ? undefined : maxOutputTokens,
  diagnosticLog: log
});
const records = new Records(dataPath, (runId, entry, details) => log.runEvent(runId, entry, details));
const service = new Service(records, request => {
  if (!process.env.DEEPSEEK_API_KEY) throw new Error('缺少 DEEPSEEK_API_KEY');
  return client({
    ...request,
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(Number(process.env.MODEL_TIMEOUT_MS) || 300000)])
  });
}, undefined, log, maxOutputTokens);
const app = createApp(service, workspaceDirectories(), log);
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
app.listen(port, '127.0.0.1').once('listening', () => {
  service.recover();
  listening = true;
  log.write('INFO', `织序服务开始监听 http://127.0.0.1:${port}`);
});
