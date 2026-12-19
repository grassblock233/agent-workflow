import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, nativeTheme, session, shell } from 'electron';
import type { FaultAction } from '../shared/bridge';
import type { NoticeMessage, QuitSummary } from '../shared/control';
import {
  createDiagnosticId,
  createLogger,
  type LogFunction,
} from '../shared/log';
import { createAppProtocolHandler, loadWebAssets, APP_URL, type WebAssets } from './app-protocol';
import { DesktopConfigStore } from './config';
import { DraftCoordinator } from './draft-coordinator';
import { HostSession, type HostFault } from './host-session';
import { HostProxy } from './host-proxy';
import { spawnHostProcess } from './host-process';
import {
  installApplicationMenu,
  registerAppProtocol,
  registerAppScheme,
} from './integrations';
import {
  ensureDesktopDirectories,
  ensurePrivateDirectory,
  hostPathsFor,
  pathIssueIsFatal,
  resolveDesktopPaths,
  type PathIssue,
} from './paths';
import { registerBridgeHandlers } from './bridge';
import {
  createNotificationCoordinator,
  type NotificationCoordinator,
} from './notifications';
import { createElectronNotifier } from './notifications-electron';
import {
  createQuitCoordinator,
  type HostQuitActions,
  type QuitCoordinator,
  type QuitDialogRequest,
} from './quit';
import {
  classifyRecovery,
  createRecoveryCoordinator,
  type RecoveryPlan,
} from './recovery';
import type { RevealHost } from './reveal';
import { resolveResourceRoot, resourcePaths, type ResourcePaths } from './resources';
import {
  configureSessionSecurity,
  createNavigationPolicy,
  hardenWebContents,
} from './security';
import { WindowGeometryStore } from './window-geometry';
import { WindowTable } from './window-table';
import { WindowManager, type ProjectVerifyResult } from './windows';
import { createDesktopTray } from './tray-electron';
import type { TrayController } from './tray';

const APP_DISPLAY_NAME = '织序 Weave';
const DESKTOP_NAME = process.env.WEAVE_DESKTOP_DEV === '1' ? 'com.weave.app.dev' : 'com.weave.app';
const HOST_HTTP_PROBE_TIMEOUT_MS = 3000;
const HOST_LIMITS = { active: 4, nodes: 8, models: 4 } as const;
const EMPTY_QUIT_SUMMARY: QuitSummary = {
  activeRuns: 0,
  pausedRuns: 0,
  pendingApprovals: 0,
  pendingInteractions: 0,
  backgroundProcesses: 0,
  projects: [],
  runs: [],
  revision: 0,
};

const paths = resolveDesktopPaths(process.env);
const preIssues: PathIssue[] = [];
const preIssue = ensurePrivateDirectory(paths.electronDataDir);
if (preIssue) preIssues.push(preIssue);
try {
  app.setPath('userData', paths.electronDataDir);
} catch {
  if (!preIssue) preIssues.push({ code: 'DIR_CREATE_FAILED', path: paths.electronDataDir });
}

const gotLock = app.requestSingleInstanceLock({ kind: 'activate' });
if (!gotLock) {
  app.quit();
} else {
  runPrimary();
}

function mergeIssues(first: readonly PathIssue[], second: readonly PathIssue[]): PathIssue[] {
  const seen = new Set<string>();
  const out: PathIssue[] = [];
  for (const issue of [...first, ...second]) {
    const key = issue.code + '\0' + issue.path;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  return out;
}

function isHostFault(value: unknown): value is HostFault {
  if (value === null || typeof value !== 'object') return false;
  const fault = value as Record<string, unknown>;
  return (
    typeof fault.stage === 'string' &&
    typeof fault.code === 'string' &&
    typeof fault.diagnosticId === 'string'
  );
}

/** 退出准备期间禁止从页面发起新的运行/重跑请求；只匹配会创建运行的路由。 */
function isNewRunRequest(request: Request): boolean {
  if (request.method !== 'POST') return false;
  let path: string;
  try {
    path = new URL(request.url).pathname;
  } catch {
    return false;
  }
  return (
    path === '/api/v1/runs' ||
    /^\/api\/v1\/projects\/[^/]+\/runs$/.test(path) ||
    /^\/api\/v1\/runs\/[^/]+\/rerun$/.test(path)
  );
}

function runPrimary(): void {
  app.setName(APP_DISPLAY_NAME);
  registerAppScheme();
  try {
    if (process.platform === 'win32') app.setAppUserModelId(DESKTOP_NAME);
    else app.setDesktopName(DESKTOP_NAME);
  } catch {
    // 桌面条目标识属于系统集成交接点；无法设置时仍以窗口标题和日志定位。
  }

  const issues = mergeIssues(preIssues, ensureDesktopDirectories(paths));
  for (const [name, directory] of [
    ['sessionData', paths.electronDataDir],
    ['cache', paths.electronCacheDir],
    ['logs', paths.logsDir],
  ] as const) {
    try {
      app.setPath(name, directory);
    } catch {
      // 目录不可用时保留 Electron 默认路径，故障页继续报告问题。
    }
  }

  const logger = createLogger({
    directory: paths.logsDir,
    name: 'desktop',
    onError: () => undefined,
  });
  const log: LogFunction = (level, event, fields) => {
    try {
      logger.log(level, event, fields);
    } catch {
      // 日志失败不影响窗口与故障页；诊断编号由调用方独立生成。
    }
  };
  for (const issue of issues) {
    log(issue.code === 'DIR_PERMISSIONS_REPAIRED' ? 'WARN' : 'ERROR', 'paths.issue', {
      code: issue.code,
    });
  }

  const config = new DesktopConfigStore(paths.desktopConfigFile);
  const resources: ResourcePaths = resourcePaths(
    resolveResourceRoot({
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appDir: join(__dirname, '..'),
    }),
  );
  const policy = createNavigationPolicy(resources.pages);
  const preloadPath = join(__dirname, '..', 'preload', 'preload.cjs');
  const table = new WindowTable();
  const windowGeometry = new WindowGeometryStore(
    join(paths.configDir, 'window-state.json'),
    (event, fields) => log('WARN', event, fields),
  );

  let windows: WindowManager | undefined;
  let drafts: DraftCoordinator | undefined;
  let tray: TrayController | undefined;
  let host: HostSession | undefined;
  let hostProxy: HostProxy | undefined;
  let webAssets: WebAssets | undefined;
  let appHandler: ((request: Request) => Promise<Response>) | undefined;
  let hostStarting = false;
  let retrying = false;
  let quitting = false;
  let shutdownComplete = false;
  let quitTask: Promise<void> | undefined;
  let pendingActivation = false;
  let faultKind: 'host' | 'config' | 'paths' | null = null;
  const recovery = createRecoveryCoordinator();
  let promptHostRecovery: ((plan?: RecoveryPlan) => Promise<void>) | undefined;
  let latestDiagnosticId = createDiagnosticId();
  let quitCoordinator: QuitCoordinator | undefined;
  let noticeCoordinator: NotificationCoordinator | undefined;
  /** 统一退出协调器就绪后替换此处；未接入时沿用原有 Host 收尾与退出。 */
  let quitRequestHandler: (() => void) | undefined;
  /** Host notice 统一去重与系统通知。 */
  let noticeHook: ((notice: NoticeMessage) => void) | undefined;
  /** 渲染进程崩溃的局部恢复提示/重载入口。 */
  let rendererGoneHook: ((windowId: string, details: { reason: string; exitCode: number }) => void) | undefined;

  const requestQuit = (): void => {
    if (quitRequestHandler) {
      quitRequestHandler();
      return;
    }
    app.quit();
  };

  /** 退出协调器使用的 Host 控制适配；无可用 Host 时按已知空闲处理，不再启动新 Host。 */
  const hostQuitActions: HostQuitActions = {
    async inspectQuit() {
      const current = host;
      if (!current || (current.state !== 'ready' && current.state !== 'preparing'))
        return { known: true, summary: EMPTY_QUIT_SUMMARY };
      try {
        const message = await current.inspectQuit();
        return { known: message.known, summary: message.summary };
      } catch {
        return { known: false, summary: EMPTY_QUIT_SUMMARY };
      }
    },
    async prepareStop() {
      const current = host;
      if (!current || current.state !== 'ready')
        return { token: 'detached', summary: EMPTY_QUIT_SUMMARY };
      const prepared = await current.prepareStop();
      return { token: prepared.token, summary: prepared.summary };
    },
    async resume() {
      const current = host;
      if (current && current.state === 'preparing') await current.resume();
    },
    async stop(token) {
      const current = host;
      if (!current || token === 'detached') return;
      await current.stop(token);
    },
  };

  const showQuitDialog = async (request: QuitDialogRequest): Promise<number> => {
    const { kind: _kind, ...options } = request;
    const parent = BrowserWindow.getFocusedWindow();
    try {
      const result = parent
        ? await dialog.showMessageBox(parent, options)
        : await dialog.showMessageBox(options);
      return result.response;
    } catch {
      return request.cancelId;
    }
  };

  /** 仅用于退出最终完成：Host 已停止后销毁托盘、解除关闭拦截并退出主进程。 */
  const finishQuit = (): void => {
    if (shutdownComplete) return;
    quitting = true;
    host = undefined;
    hostProxy?.dispose();
    hostProxy = undefined;
    windows?.disableCloseInterception();
    tray?.destroy();
    tray = undefined;
    shutdownComplete = true;
    app.quit();
  };

  const runUnifiedQuit = async (source: string): Promise<void> => {
    if (!quitCoordinator) {
      quitApplication();
      return;
    }
    if (shutdownComplete) return;
    let result;
    try {
      result = await quitCoordinator.requestQuit(source);
    } catch {
      log('WARN', 'quit.unexpected', { source });
      return;
    }
    if (result.status === 'done' || result.status === 'forced') finishQuit();
  };

  const encodeId = (value: string) => encodeURIComponent(value);

  /**
   * 通过 Host API 核对工程存在、名称与真实目录身份。页面传入的工程 ID 不可信；
   * 只有 Host 返回的清单身份与磁盘真实目录一致时才允许创建工程窗口。
   */
  const verifyProject = async (projectId: string): Promise<ProjectVerifyResult> => {
    const proxy = hostProxy;
    if (!proxy) return { ok: false, code: 'HOST_UNAVAILABLE' };
    let response: { status: number; body: unknown };
    try {
      response = await proxy.getJson('/api/v1/projects/' + encodeId(projectId));
    } catch {
      return { ok: false, code: 'HOST_UNAVAILABLE' };
    }
    if (response.status !== 200) {
      const code = (response.body as { code?: unknown } | null)?.code;
      if (response.status === 503) return { ok: false, code: 'HOST_UNAVAILABLE' };
      return {
        ok: false,
        code:
          typeof code === 'string' && code
            ? code
            : response.status === 404
              ? 'PROJECT_NOT_FOUND'
              : 'PROJECT_VERIFY_FAILED',
      };
    }
    const body = response.body as { id?: unknown; name?: unknown; path?: unknown } | null;
    if (!body || body.id !== projectId || typeof body.path !== 'string' || !body.path)
      return { ok: false, code: 'PROJECT_VERIFY_FAILED' };
    let realPath: string;
    try {
      realPath = realpathSync(body.path);
      if (!statSync(realPath).isDirectory()) throw Error('PROJECT_NOT_FOUND');
    } catch {
      return { ok: false, code: 'PROJECT_NOT_FOUND' };
    }
    try {
      const manifest = JSON.parse(readFileSync(join(realPath, '.weave', 'project.json'), 'utf8')) as {
        id?: unknown;
      };
      if (manifest?.id !== projectId) return { ok: false, code: 'PROJECT_IDENTITY_MISMATCH' };
    } catch {
      return { ok: false, code: 'PROJECT_NOT_FOUND' };
    }
    return {
      ok: true,
      project: {
        id: projectId,
        name: typeof body.name === 'string' && body.name.trim() ? body.name : projectId,
        path: realPath,
      },
    };
  };

  /** Host 只读定位查询入口；主进程只接受 Host 返回的已核对路径。 */
  const hostReveal = (): RevealHost | undefined => {
    const proxy = hostProxy;
    if (!proxy) return undefined;
    const codeOf = (status: number, body: unknown): string => {
      const code = (body as { code?: unknown } | null)?.code;
      if (status === 503) return 'HOST_UNAVAILABLE';
      if (typeof code === 'string' && code) return code;
      return status === 404 ? 'REVEAL_PATH_NOT_FOUND' : 'REVEAL_FAILED';
    };
    return {
      async project(projectId) {
        try {
          const response = await proxy.getJson('/api/v1/projects/' + encodeId(projectId));
          if (response.status !== 200) return { ok: false, code: codeOf(response.status, response.body) };
          const body = response.body as { path?: unknown } | null;
          if (!body || typeof body.path !== 'string' || !body.path)
            return { ok: false, code: 'REVEAL_PATH_NOT_FOUND' };
          return { ok: true, path: body.path };
        } catch {
          return { ok: false, code: 'HOST_UNAVAILABLE' };
        }
      },
      async target(projectId, query) {
        const suffix =
          query.kind === 'run'
            ? 'kind=run&runId=' + encodeId(query.runId)
            : 'kind=delivery&artifactId=' + encodeId(query.artifactId);
        try {
          const response = await proxy.getJson(
            '/api/v1/projects/' + encodeId(projectId) + '/reveal?' + suffix,
          );
          if (response.status !== 200) return { ok: false, code: codeOf(response.status, response.body) };
          const body = response.body as { path?: unknown } | null;
          if (!body || typeof body.path !== 'string' || !body.path)
            return { ok: false, code: 'REVEAL_PATH_NOT_FOUND' };
          return { ok: true, path: body.path };
        } catch {
          return { ok: false, code: 'HOST_UNAVAILABLE' };
        }
      },
    };
  };

  const requestOpenProject = (originWindowId?: string): void => {
    if (!windows || (quitCoordinator && !quitCoordinator.gate.allowNewWindows())) return;
    if (originWindowId) {
      windows.openProjectDialog(originWindowId);
      return;
    }
    const welcome = windows.showWelcome();
    if (welcome.windowId) windows.sendCommand(welcome.windowId, { type: 'menu', action: 'open-project' });
  };

  const loadAppAssets = (): boolean => {
    if (webAssets && appHandler) return true;
    try {
      webAssets = loadWebAssets({ manifest: resources.manifest, web: resources.web });
      const handle = createAppProtocolHandler({ assets: webAssets, proxy: () => hostProxy });
      appHandler = async (request) => {
        if (
          quitCoordinator &&
          !quitCoordinator.gate.allowUserRuns() &&
          isNewRunRequest(request)
        ) {
          log('WARN', 'quit.run.blocked', {});
          return new Response(JSON.stringify({ code: 'HOST_STOPPING' }), {
            status: 503,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          });
        }
        return handle(request);
      };
      return true;
    } catch (error) {
      log('ERROR', 'pages.assets.invalid', {
        code: error instanceof Error ? error.message : 'PAGE_RESOURCES_INVALID',
      });
      webAssets = undefined;
      appHandler = undefined;
      return false;
    }
  };
  loadAppAssets();

  const applyTheme = () => {
    nativeTheme.themeSource = config.value.theme;
  };

  const showStartupFault = (
    kind: 'host' | 'config' | 'paths',
    stage: string,
    code: string,
    diagnosticId: string,
  ) => {
    faultKind = kind;
    latestDiagnosticId = diagnosticId;
    windows?.showFault({
      stage,
      code,
      diagnosticId,
      logDirectory: paths.logsDir,
    });
  };

  const retireHost = async (): Promise<void> => {
    const current = host;
    host = undefined;
    hostProxy?.dispose();
    hostProxy = undefined;
    if (!current) return;
    try {
      await current.terminate();
    } catch {
      log('WARN', 'host.retire.failed', {});
    }
  };

  const startHost = async (): Promise<void> => {
    if (hostStarting || quitting || !windows) return;
    hostStarting = true;
    let session: HostSession | undefined;
    let proxy: HostProxy | undefined;
    try {
      await retireHost();
      if (quitting) return;
      const generation = randomUUID();
      const credential = randomBytes(32).toString('hex');
      const hostPaths = hostPathsFor(paths, resources.templates);
      proxy = new HostProxy({
        generation,
        credential,
        timeoutMs: HOST_HTTP_PROBE_TIMEOUT_MS,
      });
      faultKind = null;
      log('INFO', 'host.start', { generation, stage: 'spawn' });
      const hostLog: LogFunction = (level, event, fields) => log(level, event, fields);
      session = new HostSession({
        generation,
        paths: hostPaths,
        credential,
        limits: HOST_LIMITS,
        startupTimeoutMs: 30_000,
        stopTimeoutMs: 60_000,
        spawn: () =>
          spawnHostProcess({
            executable: process.execPath,
            entry: resources.hostEntry,
            generation,
            cwd: paths.dataDir,
            envSource: process.env,
          }),
        verifyReady: async (ready) => {
          proxy!.attach(ready.address);
          await proxy!.verify();
        },
        events: {
          log: hostLog,
          onFault: (fault) => {
            if (quitting || host !== session) return;
            latestDiagnosticId = fault.diagnosticId;
            proxy?.dispose();
            if (hostProxy === proxy) hostProxy = undefined;
            log('ERROR', 'host.fault', {
              generation,
              stage: fault.stage,
              code: fault.code,
              diagnosticId: fault.diagnosticId,
            });
            if (windows?.isAppLoaded()) {
              // 运行中的页面保留内存草稿与表单，代理已回收；由恢复入口触发新世代。
              faultKind = 'host';
              log('WARN', 'host.fault.preserve_page', { generation, stage: fault.stage });
              const plan = recovery.report({ kind: 'host-exit', code: fault.code });
              if (plan) void promptHostRecovery?.(plan);
            } else {
              showStartupFault('host', fault.stage, fault.code, fault.diagnosticId);
            }
          },
          onExit: (info) => {
            if (quitting || host !== session || info.expected) return;
            log('WARN', 'host.exit.unexpected', {
              generation,
              code: info.code ?? -1,
              signal: info.signal ?? '',
            });
            if (!windows?.isAppLoaded()) return;
            // 与 onFault 共用同一个恢复计划键；先到者负责提示，后到者被合并。
            faultKind = 'host';
            const plan = recovery.report({
              kind: 'host-exit',
              ...(info.code !== null ? { code: info.code } : {}),
            });
            if (plan) void promptHostRecovery?.(plan);
          },
          onNotice: (notice) => {
            log('INFO', 'host.notice', {
              projectId: notice.projectId,
              runId: notice.runId,
              kind: notice.kind,
            });
            // T07: 交给通知协调器去重、判断可见性并触发系统通知。
            try {
              noticeHook?.(notice);
            } catch {
              // 通知钩子异常不影响 Host 事件处理。
            }
          },
        },
      });
      host = session;
      if (!windows.isAppLoaded()) windows.showLoading();
      await session.start();
      if (host !== session || quitting || session.state !== 'ready') {
        proxy?.dispose();
        return;
      }
      hostProxy = proxy;
      windows.showApp();
    } catch (error) {
      proxy?.dispose();
      if (hostProxy === proxy) hostProxy = undefined;
      if (quitting) return;
      if (session !== undefined && host !== session) return;
      const fault: { stage: string; code: string; diagnosticId: string } = isHostFault(error)
        ? error
        : { stage: 'spawn', code: 'HOST_START_FAILED', diagnosticId: createDiagnosticId() };
      log('ERROR', 'host.start.failed', {
        stage: fault.stage,
        code: fault.code,
        diagnosticId: fault.diagnosticId,
      });
      if (windows?.isAppLoaded()) {
        faultKind = 'host';
        log('ERROR', 'host.restart.failed', {
          stage: fault.stage,
          code: fault.code,
          diagnosticId: fault.diagnosticId,
        });
        const plan = recovery.report({ kind: 'host-exit', code: fault.code });
        setTimeout(() => {
          if (!quitting && plan) void promptHostRecovery?.(plan);
        }, 0);
      } else {
        showStartupFault('host', fault.stage, fault.code, fault.diagnosticId);
      }
    } finally {
      hostStarting = false;
    }
  };

  const quitApplication = (): void => {
    if (quitTask) return;
    quitting = true;
    hostProxy?.dispose();
    hostProxy = undefined;
    quitTask = (async () => {
      const current = host;
      try {
        if (current && current.state === 'ready') {
          const prepared = await current.prepareStop();
          await current.stop(prepared.token);
        } else if (current) {
          await current.terminate();
        }
      } catch (error) {
        log('WARN', 'quit.host.failed', {
          code: isHostFault(error) ? error.code : 'HOST_QUIT_FAILED',
        });
        await current?.terminate().catch(() => undefined);
      } finally {
        host = undefined;
        shutdownComplete = true;
        // 最终退出不再经过托盘隐藏/最小化钩子。
        windows?.disableCloseInterception();
        tray?.destroy();
        tray = undefined;
        app.quit();
      }
    })();
  };

  const retryStartup = async (): Promise<void> => {
    if (retrying || quitting) return;
    retrying = true;
    try {
      const kind = faultKind;
      if (kind === 'config' || kind === 'paths') {
        const dirIssues = ensureDesktopDirectories(paths);
        for (const issue of dirIssues) {
          log(issue.code === 'DIR_PERMISSIONS_REPAIRED' ? 'WARN' : 'ERROR', 'paths.issue', {
            code: issue.code,
          });
        }
        const fatal = dirIssues.find(pathIssueIsFatal);
        if (fatal) {
          log('ERROR', 'paths.retry.failed', { code: fatal.code });
          showStartupFault('paths', 'paths', fatal.code, createDiagnosticId());
          return;
        }
        const loaded = config.reload();
        if (!loaded.ok) {
          log('ERROR', 'config.retry.failed', { code: loaded.code });
          showStartupFault('config', 'config', loaded.code, createDiagnosticId());
          return;
        }
        applyTheme();
      }
      await retireHost();
      if (quitting) return;
      faultKind = null;
      if (!loadAppAssets()) {
        log('ERROR', 'pages.assets.retry.failed', { code: 'PAGE_RESOURCES_INVALID' });
        showStartupFault('paths', 'pages', 'PAGE_RESOURCES_INVALID', createDiagnosticId());
        return;
      }
      await startHost();
    } finally {
      retrying = false;
    }
  };

  /**
   * 由恢复协调器合并后的故障计划驱动原生对话框。Host 故障重试回到同一页面；
   * 渲染器崩溃只重载对应窗口；其余分类不在此入口处理。
   */
  const promptRecovery = async (plan: RecoveryPlan, windowId?: string): Promise<void> => {
    const actions = plan.actions;
    const indexOf = (id: string): number => actions.findIndex((action) => action.id === id);
    const defaultId = Math.max(0, indexOf(plan.defaultAction));
    const cancelId = plan.cancelAction ? Math.max(0, indexOf(plan.cancelAction)) : defaultId;
    const parent =
      (windowId ? windows?.browserWindow(windowId) : undefined) ?? BrowserWindow.getFocusedWindow();
    const options = {
      type: 'warning' as const,
      title: APP_DISPLAY_NAME,
      message: plan.message,
      detail: plan.detail,
      buttons: actions.map((action) => action.label),
      defaultId,
      cancelId,
      noLink: true,
    };
    let response = cancelId;
    try {
      const result = parent
        ? await dialog.showMessageBox(parent, options)
        : await dialog.showMessageBox(options);
      response = result.response;
    } catch {
      response = cancelId;
    }
    recovery.resolve(plan);
    if (quitting) return;
    const action = actions[response]?.id ?? actions[cancelId]?.id;
    if (plan.category === 'host-recovery') {
      if (action === 'retry') await retryStartup();
      else if (action === 'quit') requestQuit();
      return;
    }
    if (plan.category === 'renderer-reload') {
      const targetWindowId = windowId ?? plan.windowId;
      if (!targetWindowId) return;
      if (action === 'reload') {
        const target = windows?.browserWindow(targetWindowId);
        if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
          windows?.focusWindow(targetWindowId);
          target.webContents.reload();
        }
        return;
      }
      if (action === 'close') {
        const info = windows?.allWindows().find((entry) => entry.windowId === targetWindowId);
        if (info?.role === 'project') windows?.closeProjectWindow(targetWindowId);
        else windows?.destroyWindow(targetWindowId);
      }
    }
  };

  promptHostRecovery = async (plan?: RecoveryPlan): Promise<void> => {
    if (quitting) return;
    const effective = plan ?? classifyRecovery({ kind: 'host-exit' });
    if (retrying) {
      recovery.resolve(effective);
      return;
    }
    await promptRecovery(effective);
  };

  rendererGoneHook = (windowId, details) => {
    if (quitting) return;
    log('WARN', 'window.renderer.recovery', { windowId, reason: details.reason });
    const plan = recovery.report({ kind: 'renderer-crash', windowId });
    if (plan) void promptRecovery(plan, windowId);
  };

  const handleFaultAction = async (action: FaultAction): Promise<void> => {
    if (action === 'quit') {
      requestQuit();
      return;
    }
    if (action === 'showLogs') {
      try {
        const failure = await shell.openPath(paths.logsDir);
        if (failure) log('WARN', 'logs.open.failed', {});
      } catch {
        log('WARN', 'logs.open.failed', {});
      }
      return;
    }
    await retryStartup();
  };

  const activateInstance = (reason: string): void => {
    if (quitCoordinator?.inProgress()) return;
    if (!windows) {
      pendingActivation = true;
      return;
    }
    const windowId = windows.focusMostRecent() ?? windows.activate();
    log('INFO', 'app.activate', { reason, windowId });
  };

  app.on('second-instance', () => {
    log('INFO', 'app.second-instance', {});
    activateInstance('second-instance');
  });
  app.on('activate', () => {
    if (!windows || quitCoordinator?.inProgress()) return;
    const windowId = windows.focusMostRecent() ?? windows.ensureWelcome();
    log('INFO', 'app.activate', { reason: 'activate', windowId });
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', (event) => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (quitRequestHandler) quitRequestHandler();
    else quitApplication();
  });
  app.on('browser-window-focus', () => {
    // 工程名、窗口列表或路由可能已变化，托盘菜单按最新窗口表刷新。
    tray?.refresh();
  });
  app.on('web-contents-created', (_event, contents) => {
    hardenWebContents(contents, policy);
  });
  process.on('SIGTERM', () => app.quit());
  process.on('SIGINT', () => app.quit());

  app
    .whenReady()
    .then(async () => {
      try {
        applyTheme();
        configureSessionSecurity(session.defaultSession, {
          onBlockedDownload: (scheme) => log('WARN', 'download.blocked', { scheme }),
          onDownloadEvent: (contents, download) => {
            windows?.sendToWebContents(contents, { type: 'download', download });
          },
        });
        registerAppProtocol(session.defaultSession.protocol, (request) => {
          if (!appHandler) {
            return Promise.resolve(
              new Response('App resources unavailable', {
                status: 500,
                headers: {
                  'content-type': 'text/plain; charset=utf-8',
                  'cache-control': 'no-store',
                  'x-content-type-options': 'nosniff',
                },
              }),
            );
          }
          return appHandler(request);
        });
        windows = new WindowManager({
          table,
          preloadPath,
          resources,
          appUrl: APP_URL,
          logDirectory: paths.logsDir,
          log,
          geometry: windowGeometry,
          verifyProject,
          beforeOpenWindow: () => quitCoordinator?.gate.allowNewWindows() ?? true,
          onWindowDestroyed: (windowId) => drafts?.disposeWindow(windowId),
          onQuitShortcut: requestQuit,
          onOpenProjectShortcut: (originWindowId) => requestOpenProject(originWindowId),
          onRendererGone: (windowId, details) => {
            // T07: 交给恢复协调器做局部提示/重载；Host 与其他窗口不受影响。
            try {
              rendererGoneHook?.(windowId, details);
            } catch {
              // 恢复钩子异常不影响主进程记录。
            }
          },
        });
        drafts = new DraftCoordinator({
          windows: () => windows?.allWindows() ?? [],
          send: (windowId, command) => windows?.sendCommand(windowId, command) ?? false,
          log,
        });
        quitCoordinator = createQuitCoordinator({
          drafts,
          host: hostQuitActions,
          dialogs: { show: showQuitDialog },
          onFinalConfirm: () => {
            quitting = true;
            hostProxy?.dispose();
            hostProxy = undefined;
          },
          forceExit: async () => {
            quitting = true;
            hostProxy?.dispose();
            hostProxy = undefined;
            const current = host;
            host = undefined;
            if (current) await current.terminate().catch(() => undefined);
          },
          log: (event, fields) => log('INFO', event, fields),
        });
        quitRequestHandler = () => {
          void runUnifiedQuit('request');
        };
        noticeCoordinator = createNotificationCoordinator({
          router: {
            focusedRun: () => windows?.focusedRun(),
            openRun: (target) => {
              if (quitting) return false;
              return (
                windows?.showRun(target.projectId, target.runId, target.interactionId) ?? false
              );
            },
            showWelcome: () => {
              if (!quitting) windows?.showWelcome();
            },
          },
          notifier: createElectronNotifier(),
          onPendingCount: (count) => {
            tray?.setPendingCount(count);
          },
          log: (event, fields) => log('INFO', event, fields),
        });
        noticeHook = (notice) => {
          noticeCoordinator?.accept(notice);
        };
        tray = createDesktopTray({
          iconPath: resources.icon,
          windows: {
            list: () => windows?.recentWindows() ?? [],
            hide: (windowId) => {
              windows?.hideWindow(windowId);
            },
            minimize: (windowId) => {
              windows?.minimizeWindow(windowId);
            },
            focus: (windowId) => windows?.focusWindow(windowId) ?? false,
            showWelcome: () => {
              windows?.showWelcome();
            },
          },
          requestQuit: () => requestQuit(),
          appName: APP_DISPLAY_NAME,
          log: (event, fields) => log('INFO', event, fields),
        });
        windows.setWindowLifecycleHandler({
          handleWindowClose: (windowId) => tray?.handleWindowClose(windowId) ?? 'minimize',
          handleWindowHidden: (windowId) => tray?.handleWindowHidden(windowId),
          handleWindowShown: (windowId) => tray?.handleWindowShown(windowId),
          handleWindowDestroyed: (info) => tray?.handleWindowDestroyed(info.windowId),
        });
        void tray.start().catch(() => undefined);
        registerBridgeHandlers({
          windows,
          policy,
          logDirectory: paths.logsDir,
          drafts,
          actions: {
            requestQuit,
            setTheme(theme) {
              config.save({ theme });
              applyTheme();
              // 从跟随系统切到同色固定主题时，Electron 不一定触发 updated。
              windows?.broadcastWindowStates();
            },
            faultAction: handleFaultAction,
            diagnosticId: () => latestDiagnosticId,
            getHostReveal: hostReveal,
          },
          log,
        });
        installApplicationMenu({
          sendMenu: (action, window) => {
            windows?.sendMenuToWindow(window, action);
          },
          openProject: (window) => {
            requestOpenProject(windows?.recordForWindow(window)?.windowId);
          },
          requestQuit,
        });
        nativeTheme.on('updated', () => {
          windows?.setWindowThemeBackground();
          windows?.broadcastWindowStates();
        });
        windows.createWelcome('loading');
        if (pendingActivation) {
          pendingActivation = false;
          activateInstance('deferred');
        }
        const fatalPath = issues.find(pathIssueIsFatal);
        if (fatalPath) {
          log('ERROR', 'paths.fatal', { code: fatalPath.code });
          showStartupFault('paths', 'paths', fatalPath.code, createDiagnosticId());
          return;
        }
        if (!config.ok) {
          const code = config.code ?? 'CONFIG_CORRUPT';
          log('ERROR', 'config.corrupt', { code });
          showStartupFault('config', 'config', code, createDiagnosticId());
          return;
        }
        if (!webAssets || !appHandler) {
          log('ERROR', 'pages.assets.missing', { code: 'PAGE_RESOURCES_INVALID' });
          showStartupFault('paths', 'pages', 'PAGE_RESOURCES_INVALID', createDiagnosticId());
          return;
        }
        void startHost();
      } catch (error) {
        const diagnosticId = createDiagnosticId();
        log('ERROR', 'app.startup.failed', {
          code: 'STARTUP_FAILED',
          diagnosticId,
          errorName: error instanceof Error ? error.name : 'Error',
        });
        if (windows) {
          windows.showFault({
            stage: 'startup',
            code: 'STARTUP_FAILED',
            diagnosticId,
            logDirectory: paths.logsDir,
          });
        } else {
          dialog.showErrorBox('织序 Weave 无法启动', `诊断编号 ${diagnosticId}`);
        }
      }
    })
    .catch((error: unknown) => {
      const diagnosticId = createDiagnosticId();
      log('ERROR', 'app.ready.failed', {
        code: 'READY_FAILED',
        diagnosticId,
        errorName: error instanceof Error ? error.name : 'Error',
      });
      dialog.showErrorBox('织序 Weave 无法启动', `诊断编号 ${diagnosticId}`);
    });
}
