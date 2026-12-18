import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { resolve } from 'node:path';
import express, { type Express } from 'express';
import { Service, type Options as ServiceOptions } from '@weave/core';
import { createHttp } from '@weave/http';

export type AuthMode = 'web' | 'bridge';
export type WebCleanup = () => void | Promise<void>;
export type WebMount = (
  app: Express,
  http: HttpServer,
) => WebCleanup | void | Promise<WebCleanup | void>;
export type ServerWeb = { static: string } | { mount: WebMount };
export type ServerLimits = { active?: number; nodes?: number; models?: number };
export type ServerListen = { host: string; port: number };

export type ServerConfig = {
  templates: string;
  database: string;
  stateDir: string;
  worktrees?: string;
  defaults?: ServiceOptions['defaults'];
  log?: ServiceOptions['log'];
  limits?: ServerLimits;
  listen: ServerListen;
  web?: ServerWeb;
  auth?: AuthMode;
  /** `auth: 'bridge'` 时由主进程经私有 IPC 传入的 32 字节随机凭证（64 位十六进制）。 */
  credential?: string;
};

export type ServerHandle = {
  address: string;
  close(): Promise<void>;
};

const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
const CREDENTIAL_PATTERN = /^[0-9a-f]{64}$/;

function check(config: ServerConfig) {
  if (config.auth !== undefined && config.auth !== 'web' && config.auth !== 'bridge') {
    throw Error('INVALID_AUTH_MODE');
  }
  if (config.auth === 'bridge') {
    if (typeof config.credential !== 'string' || config.credential.length === 0)
      throw Error('AUTH_BRIDGE_CREDENTIAL_REQUIRED');
    if (!CREDENTIAL_PATTERN.test(config.credential))
      throw Error('AUTH_BRIDGE_CREDENTIAL_INVALID');
  }
  if (!config.listen || !loopback.has(config.listen.host)) throw Error('INVALID_LISTEN_HOST');
  if (
    !Number.isSafeInteger(config.listen.port) ||
    config.listen.port < 0 ||
    config.listen.port > 65535
  )
    throw Error('INVALID_LISTEN_PORT');
  if (config.web && !('static' in config.web) && !('mount' in config.web))
    throw Error('INVALID_WEB');
  if (config.web && 'static' in config.web && !config.web.static) throw Error('INVALID_WEB');
}

function listen(http: HttpServer, options: ServerListen) {
  return new Promise<void>((resolvePromise, reject) => {
    const cleanup = () => {
      http.off('error', onError);
      http.off('listening', onListening);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onListening = () => {
      cleanup();
      resolvePromise();
    };
    http.once('error', onError);
    http.once('listening', onListening);
    http.listen(options.port, options.host);
  });
}

export async function startServer(config: ServerConfig): Promise<ServerHandle> {
  check(config);
  const service = new Service({
    templates: config.templates,
    filename: config.database,
    stateDir: config.stateDir,
    worktrees: config.worktrees,
    defaults: config.defaults,
    log: config.log,
    active: config.limits?.active,
    nodes: config.limits?.nodes,
    models: config.limits?.models,
  });
  const app = createHttp(service, {
    auth: config.auth ?? 'web',
    ...(config.auth === 'bridge' ? { credential: config.credential } : {}),
  });
  const http = createHttpServer(app);
  let cleanup: WebCleanup | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      const closed = new Promise<void>((resolvePromise, reject) => {
        if (!http.listening) {
          resolvePromise();
          return;
        }
        http.close((error) => (error ? reject(error) : resolvePromise()));
      });
      http.closeIdleConnections();
      let failure: unknown;
      try {
        await cleanup?.();
      } catch (error) {
        failure = error;
      }
      try {
        await service.close();
      } catch (error) {
        failure ??= error;
      } finally {
        http.closeAllConnections();
      }
      try {
        await closed;
      } catch (error) {
        failure ??= error;
      }
      if (failure) throw failure;
    })();
    return closing;
  };
  try {
    if (config.web) {
      if ('static' in config.web) {
        const directory = resolve(config.web.static);
        app.use(express.static(directory));
        app.get('/{*path}', (_, res) => res.sendFile(resolve(directory, 'index.html')));
      } else {
        const mounted = await config.web.mount(app, http);
        if (typeof mounted === 'function') cleanup = mounted;
      }
    }
    service.recover();
    await listen(http, config.listen);
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  const address = http.address();
  if (!address || typeof address === 'string') {
    await close();
    throw Error('INVALID_LISTEN_ADDRESS');
  }
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return { address: `http://${host}:${address.port}`, close };
}
