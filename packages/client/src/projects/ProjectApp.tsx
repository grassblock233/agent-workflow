import { SuccessToasts } from '../primitives/SuccessToasts';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import 'bootstrap-icons/font/bootstrap-icons.css';
import '@xyflow/react/dist/style.css';
import '../theme/tokens.css';
import '../theme/base.css';
import '../theme/views.css';
import '../layout/responsive.css';
import '../workflow/canvas.css';
import '../workflow/overview.css';
import '../primitives/markdown-text.css';
import '../primitives/code.css';
import '../approval/queue.css';
import './projects.css';
import './studio.css';
import '../conversation/conversation.css';
import '../run/run.css';
import './workbench.css';
import '../delivery/delivery.css';
import '../run/workflow-result.css';
import '../run/team.css';
import '../library/library.css';
import '../desktop/desktop.css';
import { accentKey, appearanceKey, restoreWebAppearance } from './ProjectMenu';
import ProjectShell from './ProjectShell';
import Welcome from './Welcome';
import { projectHash, projectRunHash, type ProjectRoute } from './logic';
import { createNavigationAdapter, type NavigationAdapter, type NavigationOutcome } from './navigation';
import DesktopFrame from '../desktop/DesktopFrame';
import {
  desktopBridge,
  revealError,
  type DesktopBridge,
  type DesktopCommand,
  type DesktopDownload,
  type DesktopMenuAction,
} from '../desktop/bridge';
import type {
  DesktopCommandHandler,
  DesktopFocusRequest,
  DesktopRegisterCommands,
} from '../desktop/commands';
import { EMPTY_DESKTOP_SHELL_STATE, type DesktopShellState } from '../desktop/menus';

type Notice = { id: number; text: string };

export function ProjectApp() {
  const bridge = useMemo<DesktopBridge | undefined>(() => desktopBridge(), []);
  const adapterRef = useRef<NavigationAdapter | null>(null);
  if (!adapterRef.current) adapterRef.current = createNavigationAdapter(bridge);
  const adapter = adapterRef.current;
  const desktop = adapter.kind === 'desktop';

  const [route, setRoute] = useState<ProjectRoute>(() => adapter.current());
  const [shellState, setShellState] = useState<DesktopShellState>();
  const [notice, setNotice] = useState<Notice>();
  const [downloads, setDownloads] = useState<DesktopDownload[]>([]);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<DesktopFocusRequest>();
  const childHandler = useRef<DesktopCommandHandler | undefined>(undefined);
  const focusSequence = useRef(0);
  const noticeSequence = useRef(0);
  const noticeTimer = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (desktop) return;
    restoreWebAppearance();
    const sync = (event: StorageEvent) => {
      if (event.key === appearanceKey || event.key === accentKey || event.key === null) {
        restoreWebAppearance();
      }
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [desktop]);

  useEffect(() => adapter.subscribe(setRoute), [adapter]);
  useEffect(
    () => () => {
      adapter.dispose();
      if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current);
    },
    [adapter],
  );

  useEffect(() => {
    if (route.screen === 'welcome') {
      setShellState(undefined);
      setFocusRequest(undefined);
    }
  }, [route.screen]);

  const showNotice = useCallback((text: string, timeoutMs = 4200) => {
    const id = ++noticeSequence.current;
    setNotice({ id, text });
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      setNotice((current) => (current?.id === id ? undefined : current));
      noticeTimer.current = undefined;
    }, timeoutMs);
  }, []);

  const registerCommands = useCallback<DesktopRegisterCommands>((handler) => {
    childHandler.current = handler;
    return () => {
      if (childHandler.current === handler) childHandler.current = undefined;
    };
  }, []);

  const runChild = useCallback(async (command: Parameters<DesktopCommandHandler>[0]) => {
    const handler = childHandler.current;
    if (!handler) return false;
    try {
      return await handler(command);
    } catch {
      return false;
    }
  }, []);

  const handleMenuAction = useCallback(
    async (action: DesktopMenuAction) => {
      if (await runChild({ type: 'menu', action })) return;
      if (!bridge) return;
      switch (action) {
        case 'new-project': {
          const result = await bridge.newProject();
          if (!result.ok && result.code !== 'QUIT_IN_PROGRESS')
            showNotice('无法打开新建工程入口，请稍后重试。');
          break;
        }
        case 'open-project': {
          const result = await bridge.openProjectDialog();
          if (!result.ok && result.code !== 'QUIT_IN_PROGRESS')
            showNotice('无法打开工程选择流程，请稍后重试。');
          break;
        }
        case 'recent':
        case 'show-welcome': {
          const result = await bridge.showWelcome();
          if (!result.ok && result.code !== 'QUIT_IN_PROGRESS')
            showNotice('无法显示欢迎页，请稍后重试。');
          break;
        }
        case 'quit': {
          await bridge.requestQuit();
          break;
        }
        case 'about': {
          setAboutOpen(true);
          break;
        }
        case 'open-logs': {
          const result = await bridge.revealItem({ kind: 'log' });
          if (!result.ok) showNotice(revealError(result.code));
          break;
        }
        case 'copy-diagnostic': {
          const result = await bridge.copyDiagnosticId();
          if (result.ok) showNotice(`已复制诊断编号 ${result.value.diagnosticId}`);
          else showNotice('复制诊断编号失败，请稍后重试。');
          break;
        }
        case 'reset-zoom': {
          await bridge.resetZoom();
          break;
        }
        case 'close-tab': {
          // 欢迎页没有可关闭的工作流标签，Ctrl+W 请求关闭窗口。
          await bridge.windowAction('requestClose');
          break;
        }
        default:
          break;
      }
    },
    [bridge, runChild, showNotice],
  );

  const handleCommand = useCallback(
    async (command: DesktopCommand) => {
      if (command.type === 'menu') {
        await handleMenuAction(command.action);
        return;
      }
      if (command.type === 'download') {
        const download = command.download;
        setDownloads((previous) => {
          const rest = previous.filter((item) => item.id !== download.id);
          const next = [...rest, download].slice(-4);
          return next;
        });
        if (download.state === 'completed' || download.state === 'cancelled' || download.state === 'failed') {
          const id = download.id;
          window.setTimeout(() => {
            setDownloads((previous) => previous.filter((item) => item.id !== id));
          }, 8000);
        }
        return;
      }
      if (command.type === 'request') {
        if (await runChild({ type: 'request', request: command.request })) return;
        // 欢迎页没有草稿；主进程查询时明确回复空集合与成功，避免把无响应当成未知。
        let result;
        if (command.request.method === 'dirty-tabs') result = { ok: true as const, value: { tabs: [] } };
        else if (command.request.method === 'save-dirty')
          result = { ok: true as const, value: { saved: true as const } };
        else result = { ok: true as const, value: { discarded: true as const } };
        try {
          await bridge?.respond(command.request.id, result);
        } catch {
          // 请求可能已超时；主进程按 UNCONFIRMED 处理。
        }
        return;
      }
      if (!bridge) return;
      if (command.type === 'navigate') {
        if (command.route === 'project' && command.projectId) {
          adapter.navigate(projectHash(command.projectId, command.workflowId));
        } else {
          adapter.navigate('');
        }
        return;
      }
      if (command.type === 'focus-run' || command.type === 'open-pending') {
        if (adapter.role !== 'project' || adapter.projectId !== command.projectId) {
          // 非目标工程窗口不直接切换页面；请主进程打开/聚焦目标工程窗口。
          void bridge.activateProject(command.projectId);
          return;
        }
        const at = ++focusSequence.current;
        const focus =
          command.type === 'open-pending'
            ? { ...(command.interactionId ? { interactionId: command.interactionId } : {}), at }
            : { at };
        setFocusRequest({ runId: command.runId, focus, at });
        adapter.navigate(projectRunHash(command.projectId, command.runId));
      }
    },
    [adapter, bridge, handleMenuAction, runChild],
  );

  useEffect(() => {
    if (!bridge) return;
    return bridge.onCommand((command) => {
      void handleCommand(command);
    });
  }, [bridge, handleCommand]);

  // 主进程用 before-input-event 处理原生按键并阻止页面收到同一事件；这里只在
  // 事件未被主进程拦截时兜底（例如自动化输入直接进入页面），两条路径不会重复触发。
  useEffect(() => {
    if (!desktop) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === 's') {
        event.preventDefault();
        void handleMenuAction('save');
      } else if (key === 'o') {
        event.preventDefault();
        void handleMenuAction('open-project');
      } else if (key === 'w') {
        event.preventDefault();
        void handleMenuAction('close-tab');
      } else if (key === 'q') {
        event.preventDefault();
        void handleMenuAction('quit');
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [desktop, handleMenuAction]);

  const enterProject = useCallback(
    async (projectId: string, workflowId?: string) => {
      const result = await adapter.enter(projectId, workflowId);
      if (!result.ok) throw Object.assign(new Error(result.code), { code: result.code });
    },
    [adapter],
  );

  const leaveProject = useCallback(async (): Promise<NavigationOutcome> => {
    return adapter.welcome();
  }, [adapter]);

  const shell = route.screen === 'project' && (
    <ProjectShell
      key={route.projectId}
      projectId={route.projectId}
      workflowId={route.workflowId}
      view={route.view}
      runId={route.runId}
      onNavigate={(hash) => adapter.navigate(hash)}
      onWelcome={leaveProject}
      desktop={desktop}
      focusRequest={focusRequest}
      onRegisterCommands={registerCommands}
      onShellState={setShellState}
    />
  );

  const welcome = route.screen === 'welcome' && (
    <Welcome
      onEnter={enterProject}
      desktop={desktop}
      onRegisterCommands={registerCommands}
    />
  );

  const content = (
    <SuccessToasts key={route.screen === 'project' ? route.projectId : 'welcome'}>
      {shell || welcome}
    </SuccessToasts>
  );
  if (!desktop) return content;

  const role = route.screen === 'welcome' ? 'welcome' : 'project';
  return (
    <>
      <DesktopFrame
        role={role}
        projectName={role === 'project' ? shellState?.projectName : undefined}
        shellState={shellState ?? EMPTY_DESKTOP_SHELL_STATE}
        onMenuAction={(action) => void handleMenuAction(action)}
        notice={notice?.text}
        downloads={downloads}
        aboutOpen={aboutOpen}
        onAboutClose={() => setAboutOpen(false)}
        onNotice={(text) => showNotice(text)}
      >
        {content}
      </DesktopFrame>
    </>
  );
}

export default ProjectApp;
