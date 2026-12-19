import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response, Router } from 'express';
import type { Service } from '@weave/core';

function text(value: unknown) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}
function numeric(value: unknown, fallback = 0) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_NUMBER');
  return n;
}
function version(value: unknown) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_VERSION');
  return n;
}
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');

/**
 * Skill and MCP management routes. All responses are filtered through the service redactor;
 * credentials are write-only and only their configured state is returned.
 */
export function capabilityRoutes(api: Router, service: Service) {
  const capabilities = service.capabilities;
  const send = (res: Response, body: unknown) => res.json(service.filter.clean(body));
  const receipts = new Map<string, { digest: string; status: number; body: unknown }>();
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
      );
    return value;
  };
  const wrap =
    (handler: (req: Request, res: Response) => unknown) =>
    (req: Request, res: Response, next: NextFunction) => {
      const run = async () => {
        const key = req.get('Idempotency-Key');
        if (!key || req.method === 'GET') {
          await handler(req, res);
          return;
        }
        if (key.length > 256) throw Error('INVALID_IDEMPOTENCY_KEY');
        const scope = req.method + ' ' + req.baseUrl + req.path;
        const digest = createHash('sha256')
          .update(JSON.stringify(stable(req.body ?? null)))
          .digest('hex');
        const cacheKey = scope + ' ' + key;
        const existing = receipts.get(cacheKey);
        if (existing) {
          if (existing.digest !== digest) {
            res.status(409).json({
              code: 'IDEMPOTENCY_CONFLICT',
              message: '同一幂等键收到了不同载荷',
            });
            return;
          }
          res.status(existing.status).json(existing.body);
          return;
        }
        let status = 200;
        let body: unknown;
        let captured = false;
        const originalJson = res.json.bind(res);
        res.json = ((value: unknown) => {
          status = res.statusCode;
          body = value;
          captured = true;
          return originalJson(value);
        }) as Response['json'];
        try {
          await handler(req, res);
        } finally {
          res.json = originalJson;
        }
        if (captured && status >= 200 && status < 300) {
          receipts.set(cacheKey, { digest, status, body });
          if (receipts.size > 500) {
            const oldest = receipts.keys().next().value;
            if (oldest !== undefined) receipts.delete(oldest);
          }
        }
      };
      Promise.resolve().then(run).then(() => undefined, next);
    };
  const projectId = (req: Request) => String(req.params.id);

  // ---------------------------------------------------------------------------
  // Skills
  // ---------------------------------------------------------------------------
  api.get(
    '/projects/:id/library/skills',
    wrap(async (req, res) => {
      const data = await capabilities.skills(projectId(req), req.query.refresh === '1');
      const source = typeof req.query.source === 'string' ? req.query.source : '';
      const query = typeof req.query.query === 'string' ? req.query.query.trim().toLowerCase() : '';
      send(res, {
        ...data,
        items: data.items.filter(
          (item) =>
            (!source || item.source === source) &&
            (!query ||
              item.id.toLowerCase().includes(query) ||
              item.description.toLowerCase().includes(query)),
        ),
      });
    }),
  );
  api.post(
    '/projects/:id/library/skills/scan',
    wrap(async (req, res) => send(res, await capabilities.skills(projectId(req), true))),
  );
  api.post(
    '/projects/:id/library/skills/import-preview',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      if (typeof body.targetSource !== 'string' || !body.targetSource.trim())
        throw Error('INVALID_SKILL_REQUEST');
      send(
        res,
        await capabilities.importPreview(projectId(req), {
          ...(typeof body.path === 'string' ? { path: body.path } : {}),
          ...(typeof body.fromSkillKey === 'string' ? { fromSkillKey: body.fromSkillKey } : {}),
          targetSource: body.targetSource,
          ...(typeof body.targetId === 'string' ? { targetId: body.targetId } : {}),
        }),
      );
    }),
  );
  api.post(
    '/projects/:id/library/skills/import',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      if (typeof body.previewId !== 'string' || typeof body.expectedDigest !== 'string')
        throw Error('INVALID_SKILL_REQUEST');
      send(
        res,
        await capabilities.importConfirm(projectId(req), {
          previewId: body.previewId,
          expectedDigest: body.expectedDigest,
        }),
      );
    }),
  );
  api.get(
    '/projects/:id/library/skills/:skillKey/file',
    wrap(async (req, res) => {
      send(
        res,
        await capabilities.skillFile(
          projectId(req),
          String(req.params.skillKey),
          typeof req.query.path === 'string' ? req.query.path : 'SKILL.md',
        ),
      );
    }),
  );
  api.get(
    '/projects/:id/library/skills/:skillKey/references',
    wrap(async (req, res) => {
      const detail = await capabilities.skill(projectId(req), String(req.params.skillKey));
      send(res, await service.skillReferences(projectId(req), detail.source, detail.id));
    }),
  );
  api.get(
    '/projects/:id/library/skills/:skillKey',
    wrap(async (req, res) => send(res, await capabilities.skill(projectId(req), String(req.params.skillKey)))),
  );
  api.post(
    '/projects/:id/library/skills',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      if (
        typeof body.source !== 'string' ||
        typeof body.id !== 'string' ||
        typeof body.content !== 'string'
      )
        throw Error('INVALID_SKILL_REQUEST');
      res.status(201);
      send(
        res,
        await capabilities.createSkill(projectId(req), {
          source: body.source,
          id: body.id,
          content: body.content,
        }),
      );
    }),
  );
  api.put(
    '/projects/:id/library/skills/:skillKey',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      if (typeof body.expectedDigest !== 'string' || typeof body.content !== 'string')
        throw Error('INVALID_SKILL_REQUEST');
      send(
        res,
        await capabilities.editSkill(projectId(req), String(req.params.skillKey), {
          content: body.content,
          expectedDigest: body.expectedDigest,
        }),
      );
    }),
  );
  api.delete(
    '/projects/:id/library/skills/:skillKey',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      const expectedDigest =
        typeof body.expectedDigest === 'string'
          ? body.expectedDigest
          : typeof req.query.expectedDigest === 'string'
            ? req.query.expectedDigest
            : '';
      if (!expectedDigest) throw Error('INVALID_SKILL_REQUEST');
      send(
        res,
        await capabilities.deleteSkill(projectId(req), String(req.params.skillKey), expectedDigest),
      );
    }),
  );
  api.get(
    '/skill-roots',
    wrap((_req, res) => send(res, capabilities.skillRoots())),
  );
  api.put(
    '/skill-roots',
    wrap((req, res) => {
      const body = req.body ?? {};
      send(res, capabilities.setSkillRoots(body.expectedVersion, body.roots));
    }),
  );

  // ---------------------------------------------------------------------------
  // MCP servers and credentials
  // ---------------------------------------------------------------------------
  api.get('/mcp/servers', (_req, res) => {
    const statuses = capabilities.mcpServers();
    send(res, {
      revision: digest(capabilities.mcp.configs()),
      servers: statuses.map((status) => ({
        ...status,
        config: capabilities.mcpConfig(status.connectionId),
        fingerprint: capabilities.mcpFingerprint(status.connectionId),
        cachedAt: capabilities.mcpCatalog(status.connectionId)?.cachedAt,
      })),
    });
  });
  api.post(
    '/mcp/servers',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      const value = body.value && typeof body.value === 'object' ? body.value : body;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_MCP_CONFIG');
      const input =
        value.enabled === undefined ? { ...value, enabled: false } : value;
      res.status(201);
      send(res, await capabilities.applyMcp(input, body.expectedVersion));
    }),
  );
  api.post(
    '/mcp/servers/probe',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      if (body.confirmed !== true) throw Error('CONFIRMATION_REQUIRED');
      const input =
        typeof body.connectionId === 'string' && body.connectionId
          ? body.connectionId
          : body.draft && typeof body.draft === 'object'
            ? body.draft
            : undefined;
      if (!input) throw Error('INVALID_MCP_PROBE');
      const operation = capabilities.startOperation('probe', () =>
        capabilities.probeMcp(input, {
          ...(body.timeoutMs === undefined ? {} : { timeoutMs: numeric(body.timeoutMs) }),
        }),
      );
      res.status(202);
      send(res, operation);
    }),
  );
  api.get(
    '/mcp/servers/:connectionId',
    wrap(async (req, res) => {
      const connectionId = String(req.params.connectionId);
      const config = capabilities.mcpConfig(connectionId);
      if (!config) throw Error('MCP_SERVER_NOT_FOUND');
      const status = capabilities.mcpServers().find((entry) => entry.connectionId === connectionId);
      send(res, {
        connectionId,
        config,
        status,
        fingerprint: capabilities.mcpFingerprint(connectionId),
        refs: credentialsFor(config, capabilities),
        version: config.version,
      });
    }),
  );
  api.put(
    '/mcp/servers/:connectionId',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      const value = body.value && typeof body.value === 'object' ? body.value : body;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_MCP_CONFIG');
      send(
        res,
        await capabilities.applyMcp(
          { ...value, connectionId: String(req.params.connectionId) },
          body.expectedVersion,
        ),
      );
    }),
  );
  api.delete(
    '/mcp/servers/:connectionId',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      const expected =
        body.expectedVersion !== undefined
          ? version(body.expectedVersion)
          : version(req.query.expectedVersion);
      await capabilities.removeMcp(String(req.params.connectionId), expected);
      send(res, { removed: true });
    }),
  );
  api.post(
    '/mcp/servers/:connectionId/enable',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      if (body.confirmed !== true) throw Error('CONFIRMATION_REQUIRED');
      const connectionId = String(req.params.connectionId);
      const expected = version(body.expectedVersion);
      const operation = capabilities.startOperation('enable', () =>
        capabilities.enableMcp(connectionId, expected),
      );
      res.status(202);
      send(res, operation);
    }),
  );
  for (const action of ['disable', 'restart', 'refresh'] as const) {
    api.post(
      `/mcp/servers/:connectionId/${action}`,
      wrap(async (req, res) => {
        const body = req.body ?? {};
        const connectionId = String(req.params.connectionId);
        const expected = version(body.expectedVersion);
        if (expected !== undefined) {
          const config = capabilities.mcpConfig(connectionId);
          if (!config) throw Error('MCP_SERVER_NOT_FOUND');
          if (config.version !== expected) throw Error('VERSION_CONFLICT');
        }
        const operation = capabilities.startOperation(action, () => {
          if (action === 'disable') return capabilities.disableMcp(connectionId, expected);
          if (action === 'restart') return capabilities.restartMcp(connectionId);
          return capabilities.refreshMcp(connectionId);
        });
        res.status(202);
        send(res, operation);
      }),
    );
  }
  api.get(
    '/mcp/servers/:connectionId/tools',
    wrap(async (req, res) => {
      const connectionId = String(req.params.connectionId);
      const cached = capabilities.mcpCatalog(connectionId);
      send(res, {
        connectionId,
        revision: cached?.revision ?? null,
        complete: cached?.catalog.complete ?? false,
        stale: cached?.stale ?? true,
        cachedAt: cached?.cachedAt ?? null,
        tools: cached?.catalog.tools ?? [],
        diagnostics: cached?.catalog.diagnostics ?? [],
      });
    }),
  );
  api.get(
    '/mcp/servers/:connectionId/references',
    wrap(async (req, res) => {
      const connectionId = String(req.params.connectionId);
      const projects: unknown[] = [];
      for (const row of service.resourceRows('workspaces')) {
        const value = row.value as {
          name?: string;
          mcpBindings?: Record<string, { connectionId: string; targetDigest: string }>;
        };
        const bindings = Object.entries(value.mcpBindings ?? {})
          .filter(([, binding]) => binding.connectionId === connectionId)
          .map(([serverId, binding]) => ({ serverId, targetDigest: binding.targetDigest }));
        if (bindings.length) projects.push({ projectId: row.id, name: value.name, bindings });
      }
      send(res, { connectionId, projects });
    }),
  );
  api.get(
    '/mcp/servers/:connectionId/diagnostics',
    wrap(async (req, res) => {
      const status = capabilities
        .mcpServers()
        .find((entry) => entry.connectionId === String(req.params.connectionId));
      if (!status) throw Error('MCP_SERVER_NOT_FOUND');
      const after = numeric(req.query.after);
      const limit = Math.min(200, numeric(req.query.limit, 50));
      const rows: { code: string; message: string; time?: string }[] = [];
      if (status.lastError) rows.push({ code: status.lastError.code, message: status.lastError.message });
      if (status.missingCredentials?.length)
        rows.push({
          code: 'MCP_CREDENTIALS_MISSING',
          message: 'missing credentials: ' + status.missingCredentials.join(', '),
        });
      if (status.cleanupPending) rows.push({ code: 'MCP_CLEANUP_PENDING', message: status.cleanupPending.message });
      send(res, rows.slice(after, after + limit));
    }),
  );
  api.get(
    '/mcp/operations/:operationId',
    wrap(async (req, res) => {
      const operation = capabilities.operation(String(req.params.operationId));
      if (!operation) throw Error('MCP_OPERATION_NOT_FOUND');
      send(res, operation);
    }),
  );
  api.get(
    '/mcp/credentials',
    wrap(async (_req, res) => send(res, { credentials: capabilities.mcpCredentials() })),
  );
  api.put(
    '/mcp/credentials/:ref',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      send(
        res,
        capabilities.setMcpCredential(
          String(req.params.ref),
          body.secret,
          version(body.expectedVersion),
        ),
      );
    }),
  );
  api.delete(
    '/mcp/credentials/:ref',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      send(
        res,
        capabilities.deleteMcpCredential(
          String(req.params.ref),
          body.expectedVersion !== undefined
            ? version(body.expectedVersion)
            : version(req.query.expectedVersion),
        ),
      );
    }),
  );

  // Management SSE stream. Clients fetch the full snapshot after subscribing.
  api.get('/projects/:id/capability-events', (req, res) => {
    const id = String(req.params.id);
    service.projects.info(id);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write('event: ready\ndata: ' + JSON.stringify({ projectId: id }) + '\n\n');
    const close = () => {
      try {
        res.end();
      } catch {
        // The peer may already be gone.
      }
    };
    const unsubscribe = service.listenCapabilities(
      (event) => {
        const record = event as { workspaceId?: string };
        if (record.workspaceId && record.workspaceId !== id) return;
        res.write('event: ' + (event as { type?: string }).type + '\ndata: ' + JSON.stringify(event) + '\n\n');
      },
      close,
    );
    const heartbeat = setInterval(() => {
      try {
        res.write(': keep-alive\n\n');
      } catch {
        close();
      }
    }, 30_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
}

function credentialsFor(
  config: { transport: unknown },
  capabilities: Service['capabilities'],
): string[] {
  const refs = new Set<string>();
  const transport = config.transport as { env?: Record<string, string>; headers?: Record<string, string> };
  const values =
    transport?.env && typeof transport.env === 'object'
      ? Object.values(transport.env)
      : transport?.headers && typeof transport.headers === 'object'
        ? Object.values(transport.headers)
        : [];
  for (const value of values)
    if (typeof value === 'string')
      for (const match of value.matchAll(/\$\{credential:([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}/g))
        refs.add(match[1]!);
  void capabilities;
  return [...refs];
}
