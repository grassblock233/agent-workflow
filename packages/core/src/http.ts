import express, { type Request, type Response, type NextFunction } from 'express';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readdirSync, realpathSync } from 'node:fs';
import { Conflict } from '@weave/dao';
import { operators, kinds } from '@weave/workflow';
import { collections, builtins, type Collection } from './catalog';
import { types } from './handlers';
import { repositoryRoutes } from './repository-http';
import { projectRoutes } from './project-http';
import type { Service } from './service';
import type { Answer, Workflow } from './public';
import { toolLibrary } from './tool-library';
type Change = { reply: unknown; owner?: string };
function numeric(value: unknown, fallback = 0) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_NUMBER');
  return n;
}
function parseAnswers(value: unknown): Answer {
  if (!Array.isArray(value)) return value as Answer;
  return Object.fromEntries(
    value.map((a) => [
      a.questionId,
      {
        selected: a.optionIds ?? [],
        ...(a.text !== undefined ? { text: a.text } : {}),
        ...(a.skip ? { skip: true } : {}),
      },
    ]),
  );
}
export function createHttp(service: Service) {
  const app = express(),
    api = express.Router();
  const cookie = randomBytes(32).toString('hex'),
    csrf = randomBytes(32).toString('hex');
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const host = req.headers.host;
    const origin = req.headers.origin;
    if (
      !host ||
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ||
      (origin && origin !== 'http://' + host) ||
      req.headers['sec-fetch-site'] === 'cross-site'
    ) {
      res.status(403).json({ code: 'ORIGIN_DENIED' });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  app.use('/api/v1', api);
  api.use(express.json({ limit: '4mb' }));
  api.get('/session', (_, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.cookie('weave_session', cookie, { httpOnly: true, sameSite: 'strict', path: '/' });
    res.json({ csrf });
  });
  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !req.headers.cookie?.split(/;\s*/).includes('weave_session=' + cookie) ||
      (req.method !== 'GET' && req.get('X-Weave-CSRF') !== csrf)
    ) {
      res.status(403).json({ code: 'SESSION_REQUIRED' });
      return;
    }
    next();
  });
  const { library, db } = service;
  const send = (res: Response, body: unknown) => res.json(service.filter.clean(body));
  api.get('/tool-library', (_, res) => send(res, toolLibrary()));
  api.get('/node-types', (_, res) =>
    send(res, { kinds, operators, nodes: types(service.ext), tools: builtins }),
  );
  api.get('/directories', (req, res) => {
    const path = realpathSync(String(req.query.path || homedir()));
    const entries = readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .map((e) => ({ name: e.name, path: join(path, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    send(res, { path, parent: dirname(path) === path ? null : dirname(path), entries });
  });
  for (const key of collections) {
    api.get('/' + key, (_, res) => send(res, library.catalog()[key]));
    api.get('/' + key + '/:id', (req, res) => {
      const item = db.resource(
        key,
        String(req.params.id),
        req.query.version ? numeric(req.query.version) : undefined,
      );
      if (!item || item.deleted) throw Error('RESOURCE_NOT_FOUND');
      send(res, item);
    });
  }
  api.post('/workflows/validate', (req, res) => send(res, service.validate(req.body.graph)));
  api.get('/runs', (_, res) => send(res, db.runs()));
  api.get('/runs/:id', (req, res) => send(res, service.snapshot(req.params.id)));
  api.get('/runs/:id/graph', (req, res) => send(res, service.snapshot(req.params.id).graph));
  api.get('/runs/:id/trace', (req, res) =>
    send(
      res,
      service.trace(
        req.params.id,
        numeric(req.query.after),
        Math.min(500, numeric(req.query.limit, 100)),
        req.query.node ? String(req.query.node) : undefined,
        req.query.invocation ? String(req.query.invocation) : undefined,
        req.query.evidence ? String(req.query.evidence) : undefined,
      ),
    ),
  );
  api.get('/runs/:id/events', (req, res) => {
    service.load(req.params.id);
    const last = req.get('Last-Event-ID');
    service.events.subscribe(
      req.params.id,
      numeric(last && /^\d+$/.test(last) ? last : req.query.after),
      res,
    );
  });
  api.get('/runs/:id/operations/:op', (req, res) => {
    const op = service.snapshot(req.params.id).operations.find((o) => o.id === req.params.op);
    if (!op) throw Error('OPERATION_NOT_FOUND');
    send(res, op);
  });
  api.get('/specs', (req, res) => send(res, service.documents.designs(String(req.query.workspaceId))));
  api.get('/specs/:id', (req, res) =>
    send(
      res,
      service.documents.read(String(req.query.workspaceId), {
        id: req.params.id,
        version: numeric(req.query.version, 1),
      }),
    ),
  );
  api.get('/artifacts', (_, res) => send(res, db.list('artifacts')));
  repositoryRoutes(api, service);
  projectRoutes(api, service);
  api.use(async (req, res) => {
    const [name, id, verb, operation, action] = req.path.slice(1).split('/');
    const body = req.body ?? {};
    const method = req.method;
    const command = method + ' ' + name + (verb ? '/' + verb : '') + (action ? '/' + action : '');
    const target = operation ?? id ?? (name === 'runs' ? body.workspaceId : name);
    // Run read-only Git probes outside SQLite. A previous receipt still takes precedence.
    const reconcile =
      name === 'runs' && method === 'POST' && verb === 'operations' && action === 'reconcile'
        ? await service
            .prepareReconciliation(id, operation, body.expectedVersion, body.remark)
            .catch((error) => () => {
              throw error;
            })
        : undefined;
    const reply = db.command(
      { subject: 'local', command, target, key: req.get('Idempotency-Key') ?? '', body },
      (): Change => {
        const version = numeric(body.expectedVersion);
        if (name === 'specs' && id === 'import' && method === 'POST')
          return {
            reply: service.documents.import(body.workspaceId, body.title, body.markdown, body.criteria),
          };
        if (name === 'artifacts' && id && verb === 'retry' && method === 'POST')
          return { reply: service.documents.retry(id, version, body.action) };
        if (collections.includes(name as Collection)) {
          const key = name as Collection;
          if (method === 'POST' && !id) {
            if (key === 'workflows') service.validate((body.value as Workflow).graph);
            const row = library.publish(key, body.value, body.id, version);
            if (key === 'workspaces') service.workspacePolicyChanged(row.id);
            return { reply: row, owner: key + '/' + row.id };
          }
          if (id && method === 'DELETE' && !verb) {
            const current = library.current(key, id);
            if ('builtIn' in current.value && current.value.builtIn) throw Error('BUILTIN_READ_ONLY');
            db.publish(key, id, version, null, true);
            if (key === 'workspaces') service.workspacePolicyChanged(id);
            return { reply: { id, deleted: true } };
          }
          if (method === 'PUT' && id && key === 'providers' && verb === 'credential')
            return { reply: library.setCredential(id, version, body.key), owner: key + '/' + id };
          if (method === 'PUT' && id && key === 'workspaces' && verb === 'grants') {
            const w = library.current('workspaces', id);
            const reply = library.publish('workspaces', { ...w.value, grants: body.grants }, id, version);
            service.workspacePolicyChanged(id);
            return { reply, owner: key + '/' + id };
          }
        }
        if (name === 'runs') {
          if (!id && method === 'POST') {
            const result = service.start(body);
            return { reply: result, owner: 'runs/' + result.id };
          }
          if (id && method === 'PUT' && verb === 'shell-policy')
            return { reply: service.setShellPolicy(id, version, body.mode), owner: 'runs/' + id };
          if (id && method === 'POST' && verb === 'rerun') {
            const result = service.rerun(id, version);
            return { reply: result, owner: 'runs/' + result.id };
          }
          if (id && method === 'DELETE' && !verb) return { reply: service.remove(id, version) };
          if (id && method === 'POST' && ['pause', 'resume', 'cancel'].includes(verb))
            return {
              reply: service.control(id, version, verb as 'pause' | 'resume' | 'cancel'),
              owner: 'runs/' + id,
            };
          if (reconcile) return { reply: reconcile(), owner: 'runs/' + id };
        }
        if (
          name === 'interactions' &&
          id &&
          ((method === 'PUT' && verb === 'draft') || (method === 'POST' && verb === 'answer'))
        ) {
          return {
            reply: service.answer(id, version, parseAnswers(body.answers), verb === 'draft', body.decision),
            owner: 'runs/' + db.lookup('interaction', id),
          };
        }
        throw Error('ENDPOINT_NOT_FOUND');
      },
    );
    send(res, reply);
  });
  api.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    const message = service.filter.text(err.message);
    const code = message.match(/^[A-Z_]{3,}/)?.[0] ?? 'INVALID_REQUEST';
    const configured = (err as Error & { status?: unknown }).status;
    const status =
      typeof configured === 'number' && configured >= 400 && configured <= 599
        ? configured
        : err instanceof Conflict
          ? 409
          : code.endsWith('_NOT_FOUND')
            ? 404
            : /DENIED|REVOKED|FORBIDDEN|READ_ONLY/.test(code)
              ? 403
              : 400;
    res
      .status(status)
      .json({ code, message, currentVersion: err instanceof Conflict ? err.currentVersion : undefined });
  });
  return app;
}
