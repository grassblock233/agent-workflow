import express from 'express';
import { Service } from './runs/service.ts';
import { Fault, obj } from './runs/types.ts';
import { workspaceDirectories } from './workspace-directories.ts';

export function createApp(service: Service, directories = workspaceDirectories()) {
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
  app.get('/api/workspaces/:ws/graph-versions/:id', (q, r) => r.json(service.version(q.params.ws, q.params.id)));
  app.post('/api/runs', (q, r) => r.status(202).json(service.start(q.body)));
  app.get('/api/analysis-sessions', (_q,r)=>r.json(service.history()));
  app.get('/api/workspaces/:id', (q,r)=>r.json(service.workspace(q.params.id)));
  app.post('/api/runs/:id/resume', async (q,r)=>{await service.resume(q.params.id);r.sendStatus(204);});
  app.post('/api/runs/:id/questions/:qid/draft',(q,r)=>{service.draft(q.params.id,q.params.qid,q.body);r.sendStatus(204);});
  app.get('/api/runs/:id', (q, r) => {
    const run = service.run(q.params.id);
    const {graph, states, input, id, ...view} = run;
    r.json({
      runId: id,
      ...view,
      ...(run.kind === 'analysis' ? {conversation: service.analysisConversation(run)} : {})
    });
  });
  app.get('/api/runs/:id/graph', (q, r) => {
    const run = service.run(q.params.id);
    r.json({
      ...run.graph,
      instances: service.db.prefix('instance', run.id + '/'),
      graphVersion: run.graphVersion,
      positions: service.db.get('layout', run.id),
      rounds: service.db.get('round-nodes', run.id),
      revision: run.revision,
      nodes: run.graph.nodes.map(n => ({
        ...n,
        state: run.states[n.id] ?? 'pending'
      }))
    });
  });
  app.get('/api/runs/:id/questions', (q, r) => r.json(service.questions(q.params.id)));
  app.get('/api/runs/:id/logs', (q, r) => r.json(service.logs(q.params.id, q.query.after)));
  app.post('/api/runs/:id/questions/:qid/answer', (q, r) => {
    service.answer(q.params.id, q.params.qid, obj(q.body).answer);
    r.sendStatus(204);
  });
  app.post('/api/runs/:id/handoff', (q, r) => r.json(service.handoff(q.params.id)));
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
    r.status(s).json({
      error: s === 500 ? '操作失败，请检查工作区与后端配置' : e.message
    });
  });
  return app;
}
