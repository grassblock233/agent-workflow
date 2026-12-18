import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { app, dialog, nativeTheme, session, shell } from 'electron';
import type { FaultAction } from '../shared/bridge';
import {
  createDiagnosticId,
  createLogger,
  type LogFunction,
} from '../shared/log';
import { openHostSession } from '../shared/host-http';
import { DesktopConfigStore } from './config';
import { HostSession, type HostFault } from './host-session';
import { spawnHostProcess } from './host-process';
import { installApplicationMenu } from './integrations';
import {
  ensureDesktopDirectories,
  ensurePrivateDirectory,
  hostPathsFor,
  pathIssueIsFatal,
  resolveXdgPaths,
  type PathIssue,
} from './paths';
import { registerBridgeHandlers } from './bridge';
import { resolveResourceRoot, resourcePaths, type ResourcePaths } from './resources';
import {
  configureSessionSecurity,
  createNavigationPolicy,
  hardenWebContents,
} from './security';
import { WindowTable } from './window-table';
import { WindowManager } from './windows';

const APP_DISPLAY_NAME = '织序 Weave';
const DESKTOP_NAME = process.env.WEAVE_DESKTOP_DEV === '1' ? 'com.weave.app.dev' : 'com.weave.app';
const HOST_HTTP_PROBE_TIMEOUT_MS = 3000;
const HOST_LIMITS = { active: 4, nodes: 8, models: 4 } as const;

const paths = resolveXdgPaths(process.env);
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

function runPrimary(): void {
  app.setName(APP_DISPLAY_NAME);
  try {
    app.setDesktopName(DESKTOP_NAME);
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

  let windows: WindowManager | undefined;
  let host: HostSession | undefined;
  let hostStarting = false;
  let retrying = false;
  let quitting = false;
  let shutdownComplete = false;
  let quitTask: Promise<void> | undefined;
  let pendingActivation = false;
  let faultKind: 'host' | 'config' | 'paths' | null = null;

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
    try {
      await retireHost();
      if (quitting) return;
      const generation = randomUUID();
      const credential = randomBytes(32).toString('hex');
      const hostPaths = hostPathsFor(paths, resources.templates);
      faultKind = null;
      log('INFO', 'host.start', { generation, stage: 'spawn' });
      const hostLog: LogFunction = (level, event, fields) => log(level, event, fields);
      session = new HostSession({
        generation,
        paths: hostPaths,
        credential,
        limits: HOST_LIMITS,
        startupTimeoutMs: 30_000,
        spawn: () =>
          spawnHostProcess({
            executable: process.execPath,
            entry: resources.hostEntry,
            generation,
            cwd: paths.dataDir,
            envSource: process.env,
          }),
        verifyReady: async (ready) => {
          await openHostSession(ready.address, HOST_HTTP_PROBE_TIMEOUT_MS);
        },
        events: {
          log: hostLog,
          onFault: (fault) => {
            if (quitting || host !== session) return;
            log('ERROR', 'host.fault', {
              generation,
              stage: fault.stage,
              code: fault.code,
              diagnosticId: fault.diagnosticId,
            });
            showStartupFault('host', fault.stage, fault.code, fault.diagnosticId);
          },
          onNotice: (notice) => {
            log('INFO', 'host.notice', {
              projectId: notice.projectId,
              runId: notice.runId,
              kind: notice.kind,
            });
          },
        },
      });
      host = session;
      windows.showLoading();
      await session.start();
      if (host !== session || quitting || session.state !== 'ready') return;
      windows.showApp();
    } catch (error) {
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
      showStartupFault('host', fault.stage, fault.code, fault.diagnosticId);
    } finally {
      hostStarting = false;
    }
  };

  const quitApplication = (): void => {
    if (quitTask) return;
    quitting = true;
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
      windows?.showLoading();
      await startHost();
    } finally {
      retrying = false;
    }
  };

  const handleFaultAction = async (action: FaultAction): Promise<void> => {
    if (action === 'quit') {
      app.quit();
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
    if (!windows) return;
    const windowId = windows.focusMostRecent() ?? windows.ensureWelcome();
    log('INFO', 'app.activate', { reason: 'activate', windowId });
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', (event) => {
    if (shutdownComplete) return;
    event.preventDefault();
    quitApplication();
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
        installApplicationMenu();
        configureSessionSecurity(session.defaultSession);
        windows = new WindowManager({
          table,
          preloadPath,
          resources,
          logDirectory: paths.logsDir,
          log,
        });
        registerBridgeHandlers({
          windows,
          policy,
          logDirectory: paths.logsDir,
          actions: {
            requestQuit: () => app.quit(),
            faultAction: handleFaultAction,
          },
          log,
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
