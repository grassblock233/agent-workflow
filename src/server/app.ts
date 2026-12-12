import express from 'express';
import type { Service } from './application/run-service.ts';
import { Fault, obj } from './runs/types.ts';
import {logError, type DiagnosticLog} from './infrastructure/diagnostic-log.ts';
type WorkspaceDirectories = {browse(path: unknown): unknown; resolve(path: unknown): string};

type Application = Pick<Service, 'bind' | 'importSpec' | 'generate' | 'version' | 'start' | 'history' | 'tasks' | 'workspace'
  | 'resume' | 'draft' | 'publishedSpec' | 'runView' | 'graphView' | 'questions' | 'logs' | 'answer' | 'handoff' | 'cancel' | 'saveVersion' | 'deleteTask'>;

export function createApp(service: Application, directories: WorkspaceDirectories, diagnostics?: DiagnosticLog) {
  const app = express();
  app.disable('x-powered-by');
  app.use('/api', (q, r, next) => {
    const host = q.get('host') ?? '',
      origin = q.get('origin');
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) || origin && origin !== `http://${host}` || q.get('sec-fetch-site') === 'cross-site') return r.status(403).json({
      error: '仅允许本地同源访问'
    });
    r.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(q.method) && !q.is('application/json')) return r.status(415).json({
      error: '需要 application/json'
    });
    next();
  });
  app.use('/api', express.json({
    limit: '2mb'
  }));
  app.get('/api/workspaces/directories', (q, r) => r.json(directories.browse(q.query.path)));
  app.post('/api/workspaces', (q, r) => {
    const path = directories.resolve(obj(q.body).path);
    return r.status(201).json(service.bind(path));
  });
  app.post('/api/workspaces/:ws/specs', (q, r) => r.status(201).json(service.importSpec(q.params.ws, obj(q.body).markdown)));
  app.post('/api/workspaces/:ws/workflows', async (q, r) => {
    const ctrl = new AbortController();
    r.once('close', () => ctrl.abort());
    const workflow = await service.generate(q.params.ws, obj(q.body).specRef, ctrl.signal);
    r.status(201).json(workflow);
  });
  app.get('/api/workspaces/:ws/graph-versions/:id', (q, r) => {
    const {specId, specVersion} = q.query;
    const spec = specId === undefined && specVersion === undefined ? undefined : {specId, version: Number(specVersion)};
    return r.json(service.version(q.params.ws, q.params.id, spec));
  });
  app.post('/api/runs', (q, r) => r.status(202).json(service.start(q.body)));
  app.get('/api/analysis-sessions', (_q,r)=>r.json(service.history()));
  app.get('/api/tasks', (_q, r) => r.json(service.tasks()));
  app.delete('/api/tasks/:id', (q, r) => {
    service.deleteTask(q.params.id);
    r.sendStatus(204);
  });
  app.get('/api/workspaces/:id', (q,r)=>r.json(service.workspace(q.params.id)));
  app.post('/api/runs/:id/resume', async (q,r)=>{await service.resume(q.params.id);r.sendStatus(204);});
  app.post('/api/runs/:id/questions/:qid/draft',(q,r)=>{service.draft(q.params.id,q.params.qid,q.body);r.sendStatus(204);});
  app.get('/api/runs/:id', (q, r) => r.json(service.runView(q.params.id)));
  app.get('/api/runs/:id/spec', (q, r) => r.json(service.publishedSpec(q.params.id)));
  app.get('/api/runs/:id/graph', (q, r) => r.json(service.graphView(q.params.id)));
  app.get('/api/runs/:id/questions', (q, r) => r.json(service.questions(q.params.id)));
  app.get('/api/runs/:id/logs', (q, r) => r.json(service.logs(q.params.id, q.query.after)));
  app.post('/api/runs/:id/questions/:qid/answer', (q, r) => {
    service.answer(q.params.id, q.params.qid, obj(q.body).answer);
    r.sendStatus(204);
  });
  app.post('/api/runs/:id/handoff', (q, r) => r.json(service.handoff(q.params.id, q.body)));
  app.post('/api/runs/:id/cancel', (q, r) => {
    service.cancel(q.params.id);
    r.sendStatus(204);
  });
  app.post('/api/graph-versions', (q, r) => r.status(201).json(service.saveVersion(q.body)));
  app.use('/api', (_q, _r, next) => next(new Fault(404, '接口不存在')));
  app.use((e: Error & {
    status?: number;
    code?: string;
  }, _q: express.Request, r: express.Response, _next: express.NextFunction) => {
    const s = e.status ?? (e.code === 'ENOENT' ? 404 : 500);
    diagnostics?.write(s >= 500 ? 'ERROR' : 'INFO', `HTTP ${_q.method} ${_q.route?.path ?? _q.path} 返回 ${s}`,
      {runId: _q.params.id ?? _q.body?.runId, correlationId: crypto.randomUUID()},
      s >= 500 ? logError(e) : {name: e.name, code: e.code});
    r.status(s).json({
      error: s === 500 ? '操作失败，请检查工作区与后端配置' : e.message
    });
  });
  return app;
}
