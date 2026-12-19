import express, { type Request, type Response, type NextFunction } from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readdirSync, realpathSync } from 'node:fs';
import { repositoryRoutes } from './repository-http';
import { projectRoutes } from './project-http';
import { capabilityRoutes } from './capability-http';
import { terminalRoutes } from './terminal-http';
import { subscribeEventStream } from './stream';
import { describeError, type Service } from '@weave/core';

function numeric(value: unknown, fallback = 0) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_NUMBER');
  return n;
}

/** 主进程代理使用的内部鉴权头；页面、preload 与普通 Web 客户端不持有它。 */
export const BRIDGE_TOKEN_HEADER = 'x-weave-desktop-token';
/** 退出准备或停止期间拒绝新的外部写请求时返回的稳定错误码。 */
export const HOST_STOPPING_CODE = 'HOST_STOPPING';
export type HttpAuthMode = 'web' | 'bridge';
export type HttpRequestGate = {
  /** 是否接受新的外部写请求；返回 false 时非安全方法返回 503 与 HOST_STOPPING。 */
  acceptsWrites(): boolean;
  /**
   * 已通过鉴权的请求进入应用；longLived 表示事件流这类不参与有限请求排空的连接。
   * 可返回一个令牌，完成时原样传回，便于调用方等待“已接收的”有限请求而不被之后到达的读请求拖延。
   */
  started(longLived: boolean): number | undefined;
  /** 请求完成或连接关闭；每个已登记请求只会调用一次。 */
  finished(longLived: boolean, token?: number): void;
};
export type HttpOptions = {
  auth?: HttpAuthMode;
  credential?: string;
  /** 可选的写入冻结与有限请求追踪门；Web 与桌面默认行为不变。 */
  gate?: HttpRequestGate;
};

const CREDENTIAL_PATTERN = /^[0-9a-f]{64}$/;

/**
 * 不以 GET 传输但只读的 API：校验、预览与连接测试。退出冻结期间仍允许，
 * 其余非安全方法一律拒绝，避免新运行、审批、保存或迁移在退出确认后开始。
 */
function isReadOnlyPost(req: Request): boolean {
  if (req.method !== 'POST') return false;
  return (
    req.path === '/workflows/validate' ||
    /^\/providers\/[^/]+\/test$/.test(req.path) ||
    /^\/projects\/[^/]+\/(validate|prompt-preview)$/.test(req.path)
  );
}

/** 事件流不参与有限请求排空；停止阶段由 Service.close 结束连接。 */
function isLongLivedRequest(req: Request): boolean {
  if (req.method !== 'GET') return false;
  return (
    /^\/runs\/[^/]+\/events$/.test(req.path) ||
    /^\/projects\/[^/]+\/capability-events$/.test(req.path) ||
    /^\/projects\/[^/]+\/terminals\/[^/]+\/events$/.test(req.path)
  );
}

/**
 * 比较凭证摘要，避免按前缀耗时泄露长度或内容。调用方仍须先校验模式与凭证格式。
 */
function credentialMatches(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const actual = createHash('sha256').update(provided).digest();
  const wanted = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actual, wanted);
}

export function createHttp(service: Service, options: HttpOptions = {}) {
  const auth = options.auth ?? 'web';
  if (auth !== 'web' && auth !== 'bridge') throw Error('INVALID_AUTH_MODE');
  let bridgeCredential: string | undefined;
  if (auth === 'bridge') {
    if (typeof options.credential !== 'string' || options.credential.length === 0)
      throw Error('AUTH_BRIDGE_CREDENTIAL_REQUIRED');
    if (!CREDENTIAL_PATTERN.test(options.credential))
      throw Error('AUTH_BRIDGE_CREDENTIAL_INVALID');
    bridgeCredential = options.credential;
  }
  const app = express(),
    api = express.Router();
  const gate = options.gate;
  const cookie = randomBytes(32).toString('hex'),
    csrf = randomBytes(32).toString('hex');
  // 本机 HTTP 鉴权会话标识；终端会话绑定到该标识与工程，重启后随新 Cookie 失效。
  const terminalOwner = createHash('sha256').update(cookie).digest('hex');
  app.disable('x-powered-by');
  if (auth === 'bridge') {
    // 必须在来源检查、JSON 解析与 session 之前统一校验；普通 Web 模式不注册该分支。
    app.use((req, res, next) => {
      if (!credentialMatches(req.get(BRIDGE_TOKEN_HEADER), bridgeCredential!)) {
        res.status(403).json({ code: 'BRIDGE_AUTH_REQUIRED' });
        return;
      }
      next();
    });
  }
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
  api.use((req, res, next) => {
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (write && !isReadOnlyPost(req) && gate && !gate.acceptsWrites()) {
      res.status(503).json({ code: HOST_STOPPING_CODE });
      return;
    }
    if (!gate) {
      next();
      return;
    }
    const longLived = isLongLivedRequest(req);
    const token = gate.started(longLived);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      gate.finished(longLived, token ?? undefined);
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  });
  const send = (res: Response, body: unknown) => res.json(service.filter.clean(body));
  api.get('/tool-library', (_, res) => send(res, service.toolCatalog()));
  api.get('/node-types', (_, res) => send(res, service.nodeCatalog()));
  api.get('/directories', (req, res) => {
    const path = realpathSync(String(req.query.path || homedir()));
    const entries = readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .map((e) => ({ name: e.name, path: join(path, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    send(res, { path, parent: dirname(path) === path ? null : dirname(path), entries });
  });
  for (const key of service.resourceCollections()) {
    api.get('/' + key, (_, res) => send(res, service.resourceRows(key)));
    api.get('/' + key + '/:id', (req, res) => {
      if (req.query.version !== undefined) throw Error('INVALID_VERSION');
      send(res, service.resourceItem(key, String(req.params.id)));
    });
  }
  api.post('/workflows/validate', (req, res) => send(res, service.validate(req.body.graph)));
  api.get('/runs', (_, res) => send(res, service.runSummaries()));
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
    service.requireRun(req.params.id);
    const last = req.get('Last-Event-ID');
    subscribeEventStream(
      service.events,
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
  api.get('/specs', (req, res) => send(res, service.specifications(String(req.query.workspaceId))));
  api.get('/specs/:id', (req, res) =>
    send(
      res,
      service.specification(
        String(req.query.workspaceId),
        String(req.params.id),
        numeric(req.query.version, 1),
      ),
    ),
  );
  api.get('/artifacts', (_, res) => send(res, service.artifacts()));
  repositoryRoutes(api, service);
  terminalRoutes(api, service, { owner: terminalOwner });
  // 关闭工程必须同时结束所属终端；这里先于 projectRoutes 注册，响应附带终端清理结果。
  api.post('/projects/:id/close', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const leaseId =
        typeof body.leaseId === 'string'
          ? body.leaseId
          : typeof req.query.leaseId === 'string'
            ? req.query.leaseId
            : undefined;
      send(res, await service.closeProject(String(req.params.id), leaseId));
    } catch (error) {
      next(error);
    }
  });
  // 成功取得/续约工程编辑会话代表工程已重新打开；清除关闭工程时置位的禁止新建标记。
  api.use((req, res, next) => {
    const match =
      req.method === 'POST' ? /^\/projects\/([^/]+)\/lease(?:\/renew)?$/.exec(req.path) : null;
    if (match) {
      res.once('finish', () => {
        if (res.statusCode >= 400) return;
        let projectId = match[1]!;
        try {
          projectId = decodeURIComponent(projectId);
        } catch {
          // 保留原始段。
        }
        service.terminals.openProject(projectId);
      });
    }
    next();
  });
  // 迁移工程前结束所属终端；清理失败时取消迁移并报告残留（取代 projectRoutes 的同名路由）。
  api.post('/projects/:id/move', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      send(
        res,
        await service.moveProject(String(req.params.id), body.path, numeric(body.expectedVersion)),
      );
    } catch (error) {
      next(error);
    }
  });
  projectRoutes(api, service);
  capabilityRoutes(api, service);
  api.use(async (req, res) => {
    const [name, id, verb, operation, action] = req.path.slice(1).split('/');
    const body = req.body ?? {};
    const method = req.method;
    const command = method + ' ' + name + (verb ? '/' + verb : '') + (action ? '/' + action : '');
    const target = operation ?? id ?? (name === 'runs' ? body.workspaceId : name);
    send(
      res,
      await service.legacyCommand({
        method,
        name,
        id,
        verb,
        operation,
        action,
        body,
        key: req.get('Idempotency-Key') ?? '',
        command,
        target,
      }),
    );
  });
  api.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    const { status, ...body } = describeError(err, (text) => service.filter.text(text));
    res.status(status).json(body);
  });
  return app;
}
