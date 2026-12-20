import { posix } from 'node:path';
import type { Request, Router } from 'express';
import type { Command, Service } from '@weave/core';

function selection(req: Request) {
  const id = req.query.deliveryId;
  if (id !== undefined && typeof id !== 'string') throw Error('INVALID_DELIVERY_ID');
  return id;
}
function version(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw Error('INVALID_VERSION');
  return value;
}

function command(req: Request, name: string, target: string): Command {
  return {
    subject: 'local',
    command: 'POST ' + name,
    target,
    key: req.get('Idempotency-Key') ?? '',
    body: req.body,
  };
}

export function repositoryRoutes(api: Router, service: Service) {
  const repos = service.repositories;
  // 工程目录内的只读变更清单；与 `/workspaces/:id/git` 的仓库根目录基线要求相互独立。
  api.get('/workspaces/:id/git/changes', async (req, res) =>
    res.json(service.filter.clean(await service.workspaceChanges(req.params.id))),
  );
  api.get('/workspaces/:id/git', async (req, res) =>
    res.json(service.filter.clean(await repos.inspect(req.params.id))),
  );
  api.post('/workspaces/:id/git', async (req, res) => {
    const { id } = req.params;
    const { expectedVersion, kind, confirmation } = req.body ?? {};
    const result = await repos.initialize(
      id,
      version(expectedVersion),
      kind,
      confirmation,
      command(req, 'workspace/git', id),
    );
    res.json(service.filter.clean(result));
  });
  api.get('/runs/:id/delivery', async (req, res) =>
    res.json(service.filter.clean(await repos.overview(req.params.id, selection(req)))),
  );
  api.get('/runs/:id/delivery/files', async (req, res) =>
    res.json(await repos.files(req.params.id, selection(req))),
  );
  api.get('/runs/:id/delivery/file', async (req, res) => {
    const { bytes, ...file } = await repos.file(req.params.id, req.query.path, selection(req));
    res.json(file);
  });
  api.get('/runs/:id/delivery/diff', async (req, res) =>
    res.json(await repos.diff(req.params.id, req.query.path, selection(req))),
  );
  api.get('/runs/:id/delivery/download', async (req, res) => {
    if (req.query.path !== undefined) {
      const file = await repos.file(req.params.id, req.query.path, selection(req));
      res.attachment(posix.basename(file.path)).type('application/octet-stream').send(file.bytes);
    } else {
      const archive = await repos.archive(req.params.id, selection(req));
      res
        .attachment('weave-' + archive.sha.slice(0, 12) + '.zip')
        .type('application/zip')
        .send(archive.bytes);
    }
  });
  api.get('/runs/:id/delivery/preview', async (req, res) => {
    const file = await repos.file(req.params.id, req.query.path, selection(req));
    if (file.text === null || !/\.html?$/i.test(file.path)) throw Error('UNSUPPORTED_DELIVERY_PREVIEW');
    res
      .set({
        'Content-Security-Policy':
          "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'SAMEORIGIN',
      })
      .type('html')
      .send(file.bytes);
  });
  api.post('/runs/:id/delivery/apply', async (req, res) => {
    const { id } = req.params;
    const body = req.body ?? {};
    const result = await repos.apply(
      id,
      { ...body, expectedVersion: version(body.expectedVersion) },
      command(req, 'run/delivery/apply', id),
    );
    res.json(result);
  });
}
