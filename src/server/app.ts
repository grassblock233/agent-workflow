import express from 'express';
import { Service } from './runs/service.ts';
import { Fault, insist, obj } from './runs/types.ts';
import { pickWorkspace } from './workspace-picker.ts';

export function createApp(service: Service, pick = pickWorkspace) {
  let picking = false;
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
  app.post('/api/workspaces', async (q, r) => {
    insist(Object.keys(obj(q.body)).length === 0, '请选择本机目录，不接受请求中的路径');
    insist(!picking, '文件夹选择器已打开', 409);
    picking = true;
    try {
      const path = await pick();
      if (path === undefined) return r.status(204).end();
      return r.status(201).json(service.bind(path));
    } finally {
      picking = false;
    }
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
