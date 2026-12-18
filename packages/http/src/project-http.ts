import type { Request, Response, Router } from 'express';
import type { Service } from '@weave/core';

function numeric(value: unknown, fallback = 0) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_NUMBER');
  return n;
}

function optionalNumeric(value: unknown) {
  if (value === undefined || value === null || value === '') return undefined;
  return numeric(value);
}

function text(value: unknown) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

/**
 * Project-directory routes. Mounted before the legacy catch-all in `createHttp`; legacy run
 * endpoints remain the transport for live events and controls.
 */
export function projectRoutes(api: Router, service: Service) {
  const { projects } = service;
  const send = (res: Response, body: unknown) => res.json(service.filter.clean(body));

  api.get('/project-templates', (_req, res) => send(res, projects.templatesSummary()));

  api.get('/projects/recent', (_req, res) => send(res, projects.recent()));
  api.delete('/projects/recent/:id', (req, res) => send(res, projects.forget(String(req.params.id))));
  api.get('/projects/recovery', (_req, res) => send(res, service.recoveryPending()));
  api.post('/projects/recovery/retry', (req, res) => {
    const body = req.body ?? {};
    send(
      res,
      service.retryRecovery(typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined),
    );
  });

  api.post('/projects', async (req, res, next) => {
    try {
      send(res, await service.augmentProjectInfo(projects.create(req.body ?? {})));
    } catch (error) {
      next(error);
    }
  });
  api.post('/projects/open', async (req, res, next) => {
    try {
      send(res, await service.augmentProjectInfo(projects.open(req.body ?? {})));
    } catch (error) {
      next(error);
    }
  });

  api.post('/projects/:id/lease', (req, res) => {
    const body = req.body ?? {};
    if (typeof body.owner !== 'string' || !body.owner.trim()) throw Error('INVALID_REQUEST');
    send(res, projects.registerLease(String(req.params.id), body.owner.trim()));
  });
  api.post('/projects/:id/lease/renew', (req, res) => {
    const body = req.body ?? {};
    send(res, projects.renewLease(String(req.params.id), String(body.leaseId ?? '')));
  });

  api.get('/projects/:id', async (req, res, next) => {
    try {
      send(res, await service.augmentProjectInfo(projects.info(String(req.params.id))));
    } catch (error) {
      next(error);
    }
  });
  api.post('/projects/:id/prompt-preview', async (req, res, next) => {
    try {
      send(res, await service.previewPrompt(String(req.params.id), req.body));
    } catch (error) {
      next(error);
    }
  });
  api.put('/projects/:id', (req, res) => send(res, projects.update(String(req.params.id), req.body ?? {})));
  api.post('/projects/:id/close', (req, res) => {
    const body = req.body ?? {};
    const leaseId =
      typeof body.leaseId === 'string'
        ? body.leaseId
        : typeof req.query.leaseId === 'string'
          ? req.query.leaseId
          : undefined;
    send(res, projects.close(String(req.params.id), leaseId));
  });

  api.get('/projects/:id/move-preview', (req, res) =>
    send(res, projects.movePreview(String(req.params.id), text(req.query.path))),
  );
  api.post('/projects/:id/move', (req, res) => {
    const body = req.body ?? {};
    send(res, projects.move(String(req.params.id), body.path, numeric(body.expectedVersion)));
  });

  api.get('/projects/:id/workflows', (req, res) => send(res, projects.workflows(String(req.params.id))));
  api.get('/projects/:id/workflows/:workflowId/form', (req, res) =>
    send(res, projects.workflowForm(String(req.params.id), String(req.params.workflowId))),
  );
  api.get('/projects/:id/workflows/:workflowId', (req, res) =>
    send(res, projects.workflow(String(req.params.id), String(req.params.workflowId))),
  );
  api.post('/projects/:id/workflows', (req, res) =>
    send(res, projects.createWorkflow(String(req.params.id), req.body ?? {})),
  );
  api.put('/projects/:id/workflows/:workflowId', (req, res) => {
    const body = req.body ?? {};
    send(
      res,
      projects.updateWorkflow(String(req.params.id), String(req.params.workflowId), {
        ...body,
        expectedVersion: numeric(body.expectedVersion),
      }),
    );
  });
  api.delete('/projects/:id/workflows/:workflowId', (req, res) =>
    send(
      res,
      projects.deleteWorkflow(
        String(req.params.id),
        String(req.params.workflowId),
        optionalNumeric(req.query.expectedVersion),
      ),
    ),
  );

  api.get('/projects/:id/modules', (req, res) =>
    send(res, projects.modules(String(req.params.id))),
  );
  api.get('/projects/:id/modules/:moduleId', (req, res) =>
    send(
      res,
      projects.module(
        String(req.params.id),
        String(req.params.moduleId),
        optionalNumeric(req.query.version),
      ),
    ),
  );
  api.post('/projects/:id/modules', (req, res) =>
    send(res, projects.createModule(String(req.params.id), req.body ?? {})),
  );
  api.put('/projects/:id/modules/:moduleId', (req, res) => {
    const body = req.body ?? {};
    send(
      res,
      projects.updateModule(String(req.params.id), String(req.params.moduleId), {
        ...body,
        expectedVersion: numeric(body.expectedVersion),
      }),
    );
  });
  api.delete('/projects/:id/modules/:moduleId', (req, res) =>
    send(
      res,
      projects.deleteModule(
        String(req.params.id),
        String(req.params.moduleId),
        optionalNumeric(req.query.expectedVersion),
      ),
    ),
  );

  api.get('/projects/:id/agents', (req, res) => send(res, projects.agents(String(req.params.id))));
  api.get('/projects/:id/agents/:agentId', (req, res) =>
    send(
      res,
      projects.agent(String(req.params.id), String(req.params.agentId), optionalNumeric(req.query.version)),
    ),
  );
  api.post('/projects/:id/agents', (req, res) =>
    send(res, projects.createAgent(String(req.params.id), req.body ?? {})),
  );
  api.put('/projects/:id/agents/:agentId', (req, res) => {
    const body = req.body ?? {};
    send(
      res,
      projects.updateAgent(String(req.params.id), String(req.params.agentId), {
        ...body,
        expectedVersion: numeric(body.expectedVersion),
      }),
    );
  });
  api.delete('/projects/:id/agents/:agentId', (req, res) =>
    send(
      res,
      projects.deleteAgent(
        String(req.params.id),
        String(req.params.agentId),
        optionalNumeric(req.query.expectedVersion),
      ),
    ),
  );

  api.get('/projects/:id/library/agents', (req, res) =>
    send(res, projects.libraryAgents(String(req.params.id))),
  );
  api.post('/projects/:id/library/agents/import', (req, res) =>
    send(res, projects.importAgent(String(req.params.id), req.body ?? {})),
  );
  api.post('/projects/:id/library/agents/publish', (req, res) =>
    send(res, projects.publishAgent(String(req.params.id), req.body ?? {})),
  );
  api.get('/projects/:id/library/agents/:agentId/references', (req, res) =>
    send(res, projects.agentReferences(String(req.params.id), String(req.params.agentId))),
  );
  api.post('/projects/:id/library/agents/:agentId/remove', (req, res) =>
    send(res, projects.removeAgent(String(req.params.id), String(req.params.agentId), req.body ?? {})),
  );
  api.get('/projects/:id/library/modules', (req, res) =>
    send(res, projects.libraryModules(String(req.params.id))),
  );

  api.post('/providers/:id/test', async (req, res) => {
    send(res, await service.testProvider(String(req.params.id), req.body ?? {}));
  });

  api.post('/projects/:id/validate', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      send(
        res,
        await service.validateProjectCapabilities(
          String(req.params.id),
          body.graph,
          body.mode === 'draft' ? 'draft' : 'run',
          typeof body.workflowId === 'string'
            ? body.workflowId
            : typeof req.query.workflowId === 'string'
              ? req.query.workflowId
              : undefined,
        ),
      );
    } catch (error) {
      next(error);
    }
  });

  api.get('/projects/:id/runs', (req, res) => send(res, projects.runs(String(req.params.id))));
  api.post('/projects/:id/runs', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('INVALID_REQUEST');
      if (typeof body.workflowId !== 'string' || !body.workflowId.trim()) throw Error('INVALID_WORKFLOW');
      const inputs =
        body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
          ? (body.inputs as Record<string, unknown>)
          : {};
      const skillSelections = Array.isArray(body.skillSelections)
        ? body.skillSelections.map((item: any) => ({
            nodeId: String(item?.nodeId ?? ''),
            source: String(item?.source ?? ''),
            id: String(item?.id ?? ''),
          }))
        : [];
      const preflight = await service.preflightRunCapabilities(
        String(req.params.id),
        body.workflowId,
        skillSelections,
      );
      if (!preflight.valid) {
        const first = preflight.issues[0]!;
        throw Error(first.code + ' ' + first.message);
      }
      send(
        res,
        service.startProject(String(req.params.id), {
          workflowId: body.workflowId,
          version: body.version == null ? undefined : numeric(body.version),
          inputs,
          title: typeof body.title === 'string' ? body.title : undefined,
          ...(skillSelections.length ? { skillSelections } : {}),
        }),
      );
    } catch (error) {
      next(error);
    }
  });
  api.post('/projects/:id/runs/:runId/save-module', (req, res) => {
    const body = req.body ?? {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('INVALID_REQUEST');
    send(res, service.saveRunModule(String(req.params.id), String(req.params.runId), body));
  });
  api.post('/projects/:id/runs/:runId/rerun-preview', (req, res) => {
    const body = req.body ?? {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('INVALID_REQUEST');
    send(res, service.rerunPreview(String(req.params.id), String(req.params.runId), body));
  });
  api.post('/projects/:id/runs/:runId/rerun', (req, res) => {
    const body = req.body ?? {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('INVALID_REQUEST');
    send(res, service.rerunFrom(String(req.params.id), String(req.params.runId), body));
  });
  api.get('/projects/:id/runs/:runId', (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const runId = String(req.params.runId);
    send(res, service.projectRunView(projectId, runId));
  });
  api.get('/projects/:id/runs/:runId/trace', (req, res) => {
    const projectId = String(req.params.id);
    const runId = String(req.params.runId);
    const after = numeric(req.query.after);
    const limit = Math.min(500, numeric(req.query.limit, 100));
    const node = req.query.node ? String(req.query.node) : undefined;
    const invocation = req.query.invocation ? String(req.query.invocation) : undefined;
    const evidence = req.query.evidence ? String(req.query.evidence) : undefined;
    send(res, service.projectRunTrace(projectId, runId, after, limit, node, invocation, evidence));
  });
  api.delete('/projects/:id/runs/:runId', (req, res) => {
    const projectId = String(req.params.id);
    const runId = String(req.params.runId);
    send(res, service.removeProjectRun(projectId, runId));
  });
}
