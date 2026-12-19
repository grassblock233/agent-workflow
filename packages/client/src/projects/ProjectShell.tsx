import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { Catalog, ProjectInfo, ProjectRun, Resource, Workflow } from '@weave/contracts';
import { api, type NodeCatalog } from '../api/index';
import { projects } from '../api/projects';
import AgentLibrary from '../library/AgentLibrary';
import ToolLibrary from '../library/ToolLibrary';
import BottomPanel, { bottomTabs, type BottomTab } from './BottomPanel';
import ModelLibrary from '../library/ModelLibrary';
import ModuleLibrary from '../library/ModuleLibrary';
import NodeCard, { cardTabs, type CardTab } from './NodeCard';
import { startTabDrag } from './tabDrag';
import ProjectSettings from '../library/ProjectSettings';
import RunHistory from '../library/RunHistory';
import RunDialog from '../run/RunDialog';
import RunView from '../run/RunView';
import type { RunFocus, RunSnapshot } from '../run/types';
import Editor, {
  blank,
  type EditorActions,
  type EditorProject,
  type EditorState,
} from '../workflow/Editor';
import Icon from '../primitives/Icon';
import PanelResize from '../layout/PanelResize';
import { OVERDRAG_COLLAPSE_DISTANCE } from '../layout/panelOverscroll';
import NewWorkflowDialog from './NewWorkflowDialog';
import DeleteWorkflowDialog from './DeleteWorkflowDialog';
import ProjectCloseDialog from './ProjectCloseDialog';
import UnsavedDialog from './UnsavedDialog';
import {
  projectModuleHistory,
  withProjectModuleTypes,
} from '../workflow/moduleLogic';
import {
  describeProjectError,
  errorCode,
  isActiveRun,
  mergeProjectCatalog,
  nextWorkflowName,
  projectHash,
  projectPageHash,
  projectRunHash,
  simpleError,
  type ProjectPageView,
  type ProjectView,
} from './logic';
import { bottomPendingTotal } from './bottomLogic';
import { ProjectLeaseKeeper, clientSessionId } from './lease';
import {
  desktopBridge,
  type DesktopRendererRequest,
  type DesktopRequestResult,
  type DesktopResult,
} from '../desktop/bridge';
import { isEditableTarget, type DesktopShellState } from '../desktop/menus';
import type {
  DesktopCommandHandler,
  DesktopFocusRequest,
  DesktopRegisterCommands,
} from '../desktop/commands';
import type { NavigationOutcome } from './navigation';

type Props = {
  projectId: string;
  workflowId?: string;
  view: ProjectView;
  runId?: string;
  onNavigate: (hash: string) => void;
  onWelcome: () => Promise<NavigationOutcome> | NavigationOutcome;
  /** 桌面模式：标题栏承载工程名，壳层隐藏重复标题并提供原生菜单命令。 */
  desktop?: boolean;
  /** 主进程通知打开运行或待办时传递的一次性焦点。 */
  focusRequest?: DesktopFocusRequest;
  onRegisterCommands?: DesktopRegisterCommands;
  onShellState?: (state: DesktopShellState) => void;
};

type Resources = { catalog: Catalog; types: NodeCatalog };

type Guard = { kind: 'tab'; workflowId: string } | { kind: 'project'; dirtyIds: string[] };

const prefKey = (name: string) => 'weave.studio.' + name;
function readPref(name: string): string | null {
  try {
    return localStorage.getItem(prefKey(name));
  } catch {
    return null;
  }
}
function writePref(name: string, value: string) {
  try {
    localStorage.setItem(prefKey(name), value);
  } catch {
    // Preferences are optional; defaults keep the workbench usable.
  }
}
const narrowQuery = '(max-width: 1100px)';
const isNarrow = () => typeof window !== 'undefined' && window.matchMedia(narrowQuery).matches;

const navItems = [
  { view: 'models', label: '模型库', icon: 'cpu' },
  { view: 'agents', label: 'Agent 节点库', icon: 'person' },
  { view: 'tools', label: '能力库', icon: 'wrench' },
  { view: 'modules', label: '模块库', icon: 'boxes' },
  { view: 'runs', label: '运行历史', icon: 'clock-history' },
  { view: 'settings', label: '工程设置', icon: 'sliders' },
] as const;

const bottomTabValues: BottomTab[] = ['logs', 'pending', 'agents', 'delivery', 'issues'];

export default function ProjectShell({
  projectId,
  workflowId,
  view,
  runId,
  onNavigate,
  onWelcome,
  desktop = false,
  focusRequest,
  onRegisterCommands,
  onShellState,
}: Props) {
  const [project, setProject] = useState<ProjectInfo>();
  const [projectError, setProjectError] = useState('');
  const [leaseState, setLeaseState] = useState<'idle' | 'active' | 'lost' | 'unsupported'>('idle');
  const [leaseError, setLeaseError] = useState('');
  const [resources, setResources] = useState<Resources>();
  const [resourcesError, setResourcesError] = useState('');
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [editorStates, setEditorStates] = useState<Record<string, EditorState>>({});
  const [reloads, setReloads] = useState<Record<string, number>>({});
  const [guard, setGuard] = useState<Guard>();
  const [closing, setClosing] = useState(false);
  const [closeState, setCloseState] = useState<
    { phase: 'busy'; activeRuns: number; pending: number } | { phase: 'failed'; message: string }
  >();
  const [nameDialog, setNameDialog] = useState<'create' | 'rename'>();
  const [deleteTarget, setDeleteTarget] = useState<Resource<Workflow>>();
  const [newWorkflowDefault, setNewWorkflowDefault] = useState('新工作流');
  const [runOpen, setRunOpen] = useState(false);
  const [runSnapshot, setRunSnapshot] = useState<{ runId: string; snapshot: RunSnapshot }>();
  const [runFocus, setRunFocus] = useState<RunFocus | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [narrow, setNarrow] = useState(isNarrow);
  const [drawerOpen, setDrawer] = useState(false);
  const drawer = narrow && drawerOpen;
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readPref('sidebar') === 'icons');
  const [workflowsExpanded, setWorkflowsExpanded] = useState(true);
  const [cardCollapsed, setCardCollapsed] = useState(() => {
    const saved = readPref('card');
    return saved ? saved === 'closed' : isNarrow();
  });
  const [cardTab, setCardTabState] = useState<CardTab>(() => {
    const saved = readPref('cardTab');
    return cardTabs.find((item) => item.id === saved)?.id ?? 'nodes';
  });
  const [bottomCollapsed, setBottomCollapsed] = useState(() => {
    const saved = readPref('bottom');
    return saved ? saved === 'closed' : isNarrow();
  });
  const [bottomTab, setBottomTabState] = useState<BottomTab>(() => {
    const saved = readPref('bottomTab');
    return bottomTabValues.includes(saved as BottomTab) ? (saved as BottomTab) : 'logs';
  });

  const tabsInitialized = useRef(false);
  const closingRef = useRef(false);
  const guardTrigger = useRef<HTMLElement | null>(null);
  const closeTrigger = useRef<HTMLElement | null>(null);
  const newWorkflowTrigger = useRef<HTMLElement | null>(null);
  const runTrigger = useRef<HTMLButtonElement | null>(null);
  const menuButton = useRef<HTMLButtonElement | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const navButton = useRef<HTMLButtonElement | null>(null);
  const menuWrap = useRef<HTMLDivElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLElement>(null);
  const actionsRef = useRef(new Map<string, EditorActions>());
  const actionBinders = useRef(new Map<string, (actions: EditorActions | undefined) => void>());
  const lastSelected = useRef<string | undefined>(undefined);
  const lastActive = useRef<string | undefined>(undefined);
  const runFocusAt = useRef(0);
  const leaseKeeper = useRef<ProjectLeaseKeeper | undefined>(undefined);
  const commandHandlerRef = useRef<DesktopCommandHandler | undefined>(undefined);
  const appliedFocusAt = useRef<number | undefined>(undefined);
  const editorStatesRef = useRef(editorStates);
  editorStatesRef.current = editorStates;

  const loadProject = useCallback(
    async (signal?: AbortSignal) => {
      const result = await projects.get(projectId, signal);
      if (!signal?.aborted) {
        setProject(result);
        setProjectError('');
        if (!tabsInitialized.current) {
          tabsInitialized.current = true;
          setOpenTabs(result.workflows.map((workflow) => workflow.id));
        }
      }
      return result;
    },
    [projectId],
  );

  const reloadProject = useCallback(async () => {
    try {
      return await loadProject();
    } catch (error) {
      setProjectError(describeProjectError(error, 'open'));
      throw error;
    }
  }, [loadProject]);

  useEffect(() => {
    const keeper = new ProjectLeaseKeeper({
      projectId,
      owner: clientSessionId(),
      transport: {
        acquire: (id, owner) => projects.lease(id, owner),
        renew: (id, leaseId) => projects.renewLease(id, leaseId),
        release: (id, leaseId) => projects.close(id, leaseId),
      },
      onState: (state, error) => {
        setLeaseState(state);
        setLeaseError(state === 'lost' && error ? describeProjectError(error, 'open') : '');
      },
      onNeedsReload: () => {
        const dirty = Object.values(editorStatesRef.current).some((state) => state.dirty);
        if (!dirty) void reloadProject().catch(() => undefined);
      },
    });
    leaseKeeper.current = keeper;
    void keeper.start();
    const visibility = () => {
      if (document.visibilityState === 'visible') void keeper.resume();
    };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      keeper.stop();
      if (leaseKeeper.current === keeper) leaseKeeper.current = undefined;
    };
  }, [projectId, reloadProject]);

  function leaseGuard() {
    if (leaseKeeper.current?.blocked)
      throw Error('PROJECT_BUSY 工程会话已失效，当前更改已保留但禁止保存；请重新取得工程锁。');
  }

  function retryLease() {
    setLeaseError('');
    const keeper = leaseKeeper.current;
    if (keeper) void keeper.start();
  }

  // Run summaries change while a workflow is being edited in another tab; keep the
  // sidebar/bottom pending counts and run-view origin fresh without reloading project files.
  const refreshRuns = useCallback(async () => {
    try {
      const runs = await projects.runs(projectId);
      setProject((current) => (current ? { ...current, runs } : current));
    } catch {
      // Polling is best-effort; the run view and run history report their own errors.
    }
  }, [projectId]);

  const projectWorkflows = project?.workflows;
  const handleRunSnapshot = useCallback((snapshot: RunSnapshot) => {
    setRunSnapshot({ runId: snapshot.id, snapshot });
    if (!snapshot.workflowId || !projectWorkflows?.some((item) => item.id === snapshot.workflowId)) return;
    setOpenTabs((previous) =>
      previous.includes(snapshot.workflowId) ? previous : [...previous, snapshot.workflowId],
    );
    lastActive.current = snapshot.workflowId;
  }, [projectWorkflows]);

  const fetchResources = useCallback(async (signal?: AbortSignal) => {
    try {
      const [catalog, types] = await Promise.all([api.catalog(), api.nodes()]);
      if (!signal?.aborted) {
        setResources({ catalog, types });
        setResourcesError('');
      }
    } catch (error) {
      if (!signal?.aborted) setResourcesError(simpleError(error, '无法读取节点目录与本机资源，请重试。'));
    }
  }, []);

  const reloadResources = useCallback(async () => {
    setResourcesError('');
    await fetchResources();
  }, [fetchResources]);

  useEffect(() => {
    const controller = new AbortController();
    void loadProject(controller.signal).catch((error) => {
      if (!controller.signal.aborted) setProjectError(describeProjectError(error, 'open'));
    });
    void fetchResources(controller.signal);
    return () => controller.abort();
  }, [loadProject, fetchResources]);

  useEffect(() => {
    const media = window.matchMedia(narrowQuery);
    const sync = () => {
      setNarrow(media.matches);
      if (!media.matches) setDrawer(false);
    };
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (!project) return;
    const ids = new Set(project.workflows.map((workflow) => workflow.id));
    setOpenTabs((previous) => {
      const next = previous.filter((id) => ids.has(id));
      return next.length === previous.length ? previous : next;
    });
  }, [project]);

  const watchingRuns = !!project?.runs.some(
    (run) =>
      run.pending > 0 ||
      ['running', 'waiting', 'pausing', 'paused', 'cancelling'].includes(run.status),
  );
  useEffect(() => {
    if (!watchingRuns) return;
    const timer = window.setInterval(() => void refreshRuns(), 2000);
    return () => window.clearInterval(timer);
  }, [watchingRuns, refreshRuns]);
  useEffect(() => {
    if (view === 'run' || view === 'runs') void refreshRuns();
  }, [view, runId, refreshRuns]);

  useEffect(() => {
    if (workflowId && openTabs.includes(workflowId)) lastActive.current = workflowId;
  }, [workflowId, openTabs]);

  useEffect(() => {
    if (!drawer) return;
    const element = sidebar.current;
    const opener = navButton.current;
    element?.querySelector<HTMLElement>('button')?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setDrawer(false);
    };
    element?.addEventListener('keydown', key);
    return () => {
      element?.removeEventListener('keydown', key);
      if (opener?.isConnected) opener.focus();
    };
  }, [drawer]);

  useEffect(() => {
    if (!menuOpen) return;
    const away = (event: PointerEvent) => {
      if (!menuWrap.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', key);
    };
  }, [menuOpen]);

  const workflowsById = useMemo(
    () => new Map((project?.workflows ?? []).map((workflow) => [workflow.id, workflow])),
    [project],
  );
  // Editor and Properties see project agents/workflows with project versions taking priority.
  const catalog = useMemo(
    () => (resources && project ? mergeProjectCatalog(resources.catalog, project) : resources?.catalog),
    [resources, project],
  );
  const projectModules = useMemo(
    () => (project ? projectModuleHistory(project) : []),
    [project],
  );
  // Agent nodes derive their ports from merged role definitions; keep the node catalog
  // in sync whenever the project or role library reloads.
  const nodeTypes = useMemo(
    () =>
      resources
        ? {
            ...resources.types,
            agents: catalog?.['agent-templates'] ?? [],
            projectWorkflows,
            projectModules,
            nodes: withProjectModuleTypes(resources.types.nodes, projectModules),
          }
        : undefined,
    [resources, catalog, projectWorkflows, projectModules],
  );
  const activeId =
    workflowId && openTabs.includes(workflowId)
      ? workflowId
      : lastActive.current && openTabs.includes(lastActive.current)
        ? lastActive.current
        : openTabs[0];
  const activeWorkflow = activeId ? workflowsById.get(activeId) : undefined;
  const activeEditor = useRef(activeId);
  activeEditor.current = activeId;
  const activeState = activeId ? editorStates[activeId] : undefined;
  const currentRunSnapshot =
    view === 'run' && runId && runSnapshot?.runId === runId ? runSnapshot.snapshot : undefined;
  const pending = project
    ? bottomPendingTotal(project.runs, currentRunSnapshot)
    : 0;
  const workspaceView = view === 'workflow' || view === 'run';
  const latestRunForActive = project?.runs.find((run) => run.workflowId === activeId);

  useEffect(() => {
    const selected = activeState?.selected;
    if (
      selected &&
      selected !== lastSelected.current &&
      !cardCollapsed &&
      view === 'workflow'
    )
      updateCardTab('properties');
    lastSelected.current = selected;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeState?.selected, cardCollapsed, view]);

  function updateCardTab(next: CardTab) {
    setCardTabState(next);
    writePref('cardTab', next);
  }
  function updateCardCollapsed(next: boolean) {
    setCardCollapsed(next);
    writePref('card', next ? 'closed' : 'open');
  }
  function updateBottomCollapsed(next: boolean) {
    setBottomCollapsed(next);
    writePref('bottom', next ? 'closed' : 'open');
  }
  function updateBottomTab(next: BottomTab) {
    setBottomTabState(next);
    writePref('bottomTab', next);
  }
  function toggleSidebar() {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    writePref('sidebar', next ? 'icons' : 'full');
  }
  function collapseSidebarByDrag() {
    setSidebarCollapsed(true);
    writePref('sidebar', 'icons');
    sidebarToggle.current?.focus({ preventScroll: true });
  }
  function bindActionsFor(id: string) {
    let binder = actionBinders.current.get(id);
    if (!binder) {
      binder = (actions) => {
        if (actions) actionsRef.current.set(id, actions);
        else actionsRef.current.delete(id);
      };
      actionBinders.current.set(id, binder);
    }
    return binder;
  }
  const updateEditorState = useCallback((id: string, next: EditorState) => {
    setEditorStates((previous) => {
      const old = previous[id];
      if (
        old &&
        old.validation === next.validation &&
        old.draft === next.draft &&
        old.graph === next.graph &&
        old.node === next.node &&
        old.selected === next.selected &&
        old.selection === next.selection &&
        old.path === next.path &&
        old.canUndo === next.canUndo &&
        old.canRedo === next.canRedo &&
        old.dirty === next.dirty &&
        old.busy === next.busy &&
        old.clipboardReady === next.clipboardReady
      )
        return previous;
      return { ...previous, [id]: next };
    });
  }, []);

  useEffect(() => {
    if (!onRegisterCommands) return;
    return onRegisterCommands((command) => commandHandlerRef.current?.(command) ?? false);
  }, [onRegisterCommands]);

  useEffect(() => {
    if (!focusRequest || focusRequest.runId !== runId || view !== 'run') return;
    if (appliedFocusAt.current === focusRequest.at) return;
    appliedFocusAt.current = focusRequest.at;
    setRunFocus({ ...focusRequest.focus, at: ++runFocusAt.current });
  }, [focusRequest, runId, view]);

  useEffect(() => {
    if (!onShellState) return;
    onShellState({
      projectName: project?.name,
      hasProject: !!project,
      activeWorkflow: !!activeWorkflow,
      canSave: !!activeWorkflow && !!activeState && !activeState.busy && !closing,
      canCloseProject: !!project && !closing && !closeState,
      hasTabs: openTabs.length > 0,
      workflowView: view === 'workflow',
      canUndo: !!activeState?.canUndo,
      canRedo: !!activeState?.canRedo,
      canCopy: !!activeState && activeState.selection.length > 0,
      canCut: !!activeState && activeState.selection.length > 0,
      canPaste: !!activeState?.clipboardReady,
      canSelectAll: !!activeState && activeState.graph.nodes.length > 0,
      sidebarAvailable: !!project,
      bottomAvailable: workspaceView,
    });
  }, [
    onShellState,
    project,
    activeWorkflow,
    activeState,
    openTabs.length,
    view,
    closeState,
    closing,
    workspaceView,
  ]);

  function openWorkflow(id: string) {
    if (!workflowsById.has(id)) return;
    setOpenTabs((previous) => (previous.includes(id) ? previous : [...previous, id]));
    if (narrow) setDrawer(false);
    onNavigate(projectHash(projectId, id));
  }

  function goPage(target: ProjectPageView) {
    if (narrow) setDrawer(false);
    setMenuOpen(false);
    onNavigate(projectPageHash(projectId, target));
  }

  function goWorkflow() {
    const target = activeId ?? openTabs[0] ?? project?.workflows[0]?.id;
    if (target) openWorkflow(target);
    else {
      if (narrow) setDrawer(false);
      onNavigate(projectHash(projectId));
    }
  }

  function openNewWorkflow(trigger?: HTMLElement | null) {
    if (trigger) newWorkflowTrigger.current = trigger;
    setNewWorkflowDefault(nextWorkflowName(project?.workflows.map((item) => item.value.name) ?? []));
    setNameDialog('create');
  }

  async function createWorkflow(name: string) {
    leaseGuard();
    const resource = await projects.createWorkflow(projectId, { value: { name, graph: blank() } });
    setProject((current) =>
      current ? { ...current, workflows: [...current.workflows, resource] } : current,
    );
    setOpenTabs((previous) => (previous.includes(resource.id) ? previous : [...previous, resource.id]));
    onNavigate(projectHash(projectId, resource.id));
  }

  function editorProjectFor(workflow: Resource<Workflow>): EditorProject {
    return {
      validate: async (graph) => {
        await projects.validate(projectId, graph);
      },
      save: async (value, expectedVersion) => {
        leaseGuard();
        return projects.saveWorkflow(projectId, workflow.id, { value, expectedVersion });
      },
      copy: async (value) => {
        leaseGuard();
        return projects.createWorkflow(projectId, { value });
      },
      reload: async () => {
        const fresh = await projects.workflow(projectId, workflow.id);
        setProject((current) =>
          current
            ? {
                ...current,
                workflows: current.workflows.map((item) => (item.id === fresh.id ? fresh : item)),
              }
            : current,
        );
        setReloads((previous) => ({
          ...previous,
          [workflow.id]: (previous[workflow.id] ?? 0) + 1,
        }));
      },
      saved: (resource, kind) => {
        setProject((current) =>
          current
            ? {
                ...current,
                workflows:
                  kind === 'copy'
                    ? [...current.workflows, resource]
                    : current.workflows.map((item) => (item.id === resource.id ? resource : item)),
              }
            : current,
        );
        if (kind === 'copy') {
          setOpenTabs((previous) =>
            previous.includes(resource.id) ? previous : [...previous, resource.id],
          );
          onNavigate(projectHash(projectId, resource.id));
        }
        void reloadProject().catch(() => undefined);
      },
    };
  }

  function dirtyFor(id: string) {
    return !!editorStates[id]?.dirty;
  }

  function closeTabNow(id: string, navigate = true) {
    const index = openTabs.indexOf(id);
    const remaining = openTabs.filter((tab) => tab !== id);
    setOpenTabs(remaining);
    setEditorStates((previous) => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
    actionsRef.current.delete(id);
    if (id === activeId && navigate) {
      const next = remaining[index] ?? remaining[index - 1] ?? remaining[0];
      onNavigate(next ? projectHash(projectId, next) : projectHash(projectId));
    }
  }

  function requestCloseTab(id: string, trigger?: HTMLElement | null) {
    if (!dirtyFor(id)) {
      closeTabNow(id);
      return;
    }
    guardTrigger.current =
      trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setGuard({ kind: 'tab', workflowId: id });
  }

  async function activeRunSummary(): Promise<{ active: number; pending: number }> {
    const summarize = (runs: ProjectRun[]) => ({
      active: runs.filter((run) => isActiveRun(run)).length,
      pending: runs.reduce((sum, run) => sum + Math.max(0, run.pending ?? 0), 0),
    });
    try {
      return summarize(await projects.runs(projectId));
    } catch {
      return summarize(project?.runs ?? []);
    }
  }

  async function releaseEditingRef(): Promise<{ released: boolean; code?: string }> {
    const keeper = leaseKeeper.current;
    if (keeper && keeper.state !== 'unsupported') return keeper.close();
    try {
      await projects.close(projectId);
      return { released: true };
    } catch (error) {
      return { released: false, code: errorCode(error) ?? 'PROJECT_CLOSE_FAILED' };
    }
  }

  /**
   * 显式关闭工程：先确认运行占用并处理草稿，再释放编辑引用，成功后才销毁窗口或返回欢迎页。
   * 仍被运行持有时提示后台继续；释放失败保留窗口与草稿并允许重试。
   */
  async function closeProject(skipBusyConfirmation = false) {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    setCloseState(undefined);
    try {
      if (!skipBusyConfirmation) {
        const summary = await activeRunSummary();
        if (summary.active > 0 || summary.pending > 0) {
          setCloseState({ phase: 'busy', activeRuns: summary.active, pending: summary.pending });
          return;
        }
      }
      const outcome = await releaseEditingRef();
      if (!outcome.released) {
        setCloseState({
          phase: 'failed',
          message:
            '无法确认工程编辑会话已释放；当前窗口与草稿已保留，可以重试关闭或返回工程。' +
            (outcome.code ? `（${outcome.code}）` : ''),
        });
        return;
      }
      const result = await onWelcome();
      if (result && !result.ok) {
        setCloseState({
          phase: 'failed',
          message: '工程会话已释放，但关闭窗口或返回欢迎页失败；当前窗口已保留，可以重试关闭。',
        });
      }
    } catch (error) {
      setCloseState({
        phase: 'failed',
        message: simpleError(error, '关闭工程失败，当前窗口与草稿已保留，请重试。'),
      });
    } finally {
      closingRef.current = false;
      setClosing(false);
    }
  }

  function requestProjectClose(trigger?: HTMLElement | null) {
    if (closingRef.current) return;
    closeTrigger.current =
      trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const dirtyIds = openTabs.filter((id) => dirtyFor(id));
    if (!dirtyIds.length) {
      void closeProject();
      return;
    }
    guardTrigger.current = closeTrigger.current;
    setGuard({ kind: 'project', dirtyIds });
  }

  function saveActiveWorkflow(): boolean {
    if (!activeWorkflow || !activeState || activeState.busy) return true;
    void actionsRef.current.get(activeWorkflow.id)?.save('save');
    return true;
  }

  function handleEditAction(
    action: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'select-all',
  ): boolean {
    const target = typeof document !== 'undefined' ? document.activeElement : null;
    const bridge = desktopBridge();
    if (isEditableTarget(target)) {
      const mapped = action === 'select-all' ? 'selectAll' : action;
      if (bridge) void bridge.editAction(mapped);
      else if (typeof document !== 'undefined') {
        try {
          document.execCommand(mapped);
        } catch {
          // 非桌面环境没有原生编辑桥接时保留浏览器默认行为。
        }
      }
      return true;
    }
    if (view !== 'workflow' || !activeId) return true;
    const actions = actionsRef.current.get(activeId);
    if (!actions) return true;
    if (action === 'undo') actions.undo();
    else if (action === 'redo') actions.redo();
    else if (action === 'cut') actions.cut();
    else if (action === 'copy') actions.copy();
    else if (action === 'paste') actions.paste();
    else actions.selectAll();
    return true;
  }

  function handleCloseTab(): boolean {
    if (activeId && openTabs.includes(activeId)) {
      requestCloseTab(activeId);
      return true;
    }
    void desktopBridge()?.windowAction('requestClose');
    return true;
  }

  function toggleSidebarFromMenu(): boolean {
    if (narrow) setDrawer((open) => !open);
    else toggleSidebar();
    return true;
  }

  async function respondDraft(
    requestId: string,
    result: DesktopResult<DesktopRequestResult>,
  ): Promise<void> {
    try {
      await desktopBridge()?.respond(requestId, result);
    } catch {
      // 请求可能已超时；主进程按 UNCONFIRMED 处理。
    }
  }

  async function handleDraftRequest(request: DesktopRendererRequest): Promise<boolean> {
    if (request.method === 'dirty-tabs') {
      const tabs = openTabs
        .filter((id) => dirtyFor(id))
        .map((id) => ({
          projectId,
          workflowId: id,
          name:
            editorStatesRef.current[id]?.draft.name ??
            workflowsById.get(id)?.value.name ??
            id,
        }));
      await respondDraft(request.id, { ok: true, value: { tabs } });
      return true;
    }
    if (request.method === 'save-dirty') {
      const requested =
        request.workflowIds !== undefined
          ? request.workflowIds.filter((id) => openTabs.includes(id) && dirtyFor(id))
          : openTabs.filter((id) => dirtyFor(id));
      for (const id of requested) {
        const name =
          editorStatesRef.current[id]?.draft.name ?? workflowsById.get(id)?.value.name ?? id;
        let saved = false;
        try {
          saved = (await actionsRef.current.get(id)?.save('save')) ?? false;
        } catch {
          saved = false;
        }
        if (!saved) {
          // 保存失败或版本冲突：定位到首个失败标签，保留草稿与错误提示，由退出流程取消退出。
          if (id !== activeId || view !== 'workflow') onNavigate(projectHash(projectId, id));
          await respondDraft(request.id, {
            ok: true,
            value: {
              saved: false,
              failedWorkflowId: id,
              failedName: name,
              code: 'SAVE_FAILED',
              message: `工作流“${name}”保存失败或版本冲突，草稿已保留。`,
            },
          });
          return true;
        }
      }
      await respondDraft(request.id, { ok: true, value: { saved: true } });
      return true;
    }
    const targets =
      request.workflowIds !== undefined ? request.workflowIds : openTabs;
    for (const id of targets) actionsRef.current.get(id)?.discard();
    setGuard(undefined);
    setCloseState(undefined);
    await respondDraft(request.id, { ok: true, value: { discarded: true } });
    return true;
  }

  commandHandlerRef.current = async (command) => {
    if (command.type === 'request') return handleDraftRequest(command.request);
    switch (command.action) {
      case 'save':
        return saveActiveWorkflow();
      case 'close-project':
        requestProjectClose();
        return true;
      case 'close-tab':
        return handleCloseTab();
      case 'undo':
      case 'redo':
      case 'cut':
      case 'copy':
      case 'paste':
      case 'select-all':
        return handleEditAction(command.action);
      case 'toggle-sidebar':
        return toggleSidebarFromMenu();
      case 'toggle-bottom':
        if (view === 'workflow' || view === 'run') updateBottomCollapsed(!bottomCollapsed);
        return true;
      default:
        return false;
    }
  };

  function renameActive() {
    if (!activeWorkflow) return;
    const current = activeState?.draft.name ?? activeWorkflow.value.name;
    newWorkflowTrigger.current = menuButton.current;
    setNewWorkflowDefault(current);
    setNameDialog('rename');
  }

  async function openRunDialog(trigger?: HTMLElement | null) {
    if (!activeWorkflow || !activeState || activeState.busy) return;
    if (activeState.dirty) {
      const saved = await actionsRef.current.get(activeWorkflow.id)?.save('save');
      if (!saved || activeEditor.current !== activeWorkflow.id) return;
    }
    if (trigger) runTrigger.current = trigger as HTMLButtonElement;
    setRunOpen(true);
  }

  function openRun(id: string, focus?: RunFocus) {
    if (narrow) setDrawer(false);
    setMenuOpen(false);
    setRunFocus(focus ? { ...focus, at: ++runFocusAt.current } : null);
    onNavigate(projectRunHash(projectId, id));
  }
  function focusRun(id: string, focus?: RunFocus) {
    openRun(id, focus);
  }
  function editRunWorkflow() {
    const target = currentRunSnapshot?.workflowId ?? activeId;
    if (target && workflowsById.has(target)) openWorkflow(target);
    else goWorkflow();
  }

  function onTabKeys(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    if (!tabs.length) return;
    const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next]?.focus();
  }

  const iconsOnly = sidebarCollapsed && !narrow;
  const guardName =
    guard?.kind === 'tab'
      ? (editorStates[guard.workflowId]?.draft.name ??
        workflowsById.get(guard.workflowId)?.value.name ??
        '当前工作流')
      : guard?.kind === 'project'
        ? (editorStates[guard.dirtyIds[0]]?.draft.name ?? '当前工作流')
        : '当前工作流';

  const showWorkflows = !iconsOnly && workflowsExpanded;
  const workflowView = view === 'workflow' || view === 'run';

  return (
    <div className="studio-shell">
      {drawer && (
        <button
          type="button"
          className="studio-shade"
          tabIndex={-1}
          aria-label="关闭导航"
          onClick={() => setDrawer(false)}
        />
      )}
      <aside
        ref={sidebar}
        className="studio-sidebar"
        id="studio-sidebar"
        data-collapsed={iconsOnly ? 'true' : 'false'}
        data-open={drawer}
        inert={narrow && !drawer}
        aria-label="工作区导航"
      >
        <div className="studio-side-head">
          <span className="proj-brand-mark">
            <Icon name="diagram-3-fill" size={17} />
          </span>
          {!iconsOnly && (
            <span className="studio-wordmark">
              织序 <small>WEAVE</small>
            </span>
          )}
        </div>
        {!narrow && (
          <button
            ref={sidebarToggle}
            type="button"
            className="studio-nav-item studio-collapse"
            aria-label={iconsOnly ? '展开侧栏' : '收起侧栏'}
            aria-expanded={!iconsOnly}
            aria-controls="studio-navigation"
            title={iconsOnly ? '展开侧栏' : '收起侧栏'}
            onClick={toggleSidebar}
          >
            <Icon name={iconsOnly ? 'chevron-right' : 'chevron-left'} size={16} />
            {!iconsOnly && <span className="studio-nav-label">收起侧栏</span>}
          </button>
        )}
        <nav className="studio-nav" id="studio-navigation">
          <button
            type="button"
            className="studio-nav-item"
            aria-label="工作流分组"
            aria-expanded={showWorkflows}
            aria-controls={showWorkflows && project ? 'studio-workflows' : undefined}
            aria-current={!showWorkflows && workflowView ? 'page' : undefined}
            title={showWorkflows ? '收起工作流' : '展开工作流'}
            onClick={() => {
              if (iconsOnly) toggleSidebar();
              setWorkflowsExpanded(!showWorkflows);
            }}
          >
            <Icon name="diagram-3" size={16} />
            {!iconsOnly && (
              <>
                <span className="studio-nav-label">工作流</span>
                {project && <small className="studio-count">{project.workflows.length}</small>}
                <span className="studio-workflow-arrow">
                  <Icon name={showWorkflows ? 'chevron-down' : 'chevron-right'} size={11} />
                </span>
              </>
            )}
          </button>
          {showWorkflows && project && (
            <div className="studio-workflow-list" id="studio-workflows">
              {project.workflows.map((workflow) => {
                const active = workflow.id === activeId && workflowView;
                const name = editorStates[workflow.id]?.draft.name ?? workflow.value.name;
                return (
                  <div className="studio-workflow-row" key={workflow.id}>
                    <button
                      type="button"
                      className={'studio-workflow-link' + (active ? ' is-active' : '')}
                      aria-current={active ? 'page' : undefined}
                      title={name}
                      onClick={() => openWorkflow(workflow.id)}
                    >
                      <Icon name="diagram-3" size={12} />
                      <span className="studio-workflow-name">{name}</span>
                      {dirtyFor(workflow.id) && (
                        <span className="studio-dirty-dot" aria-label="有未保存的更改" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="studio-icon-btn studio-workflow-delete"
                      aria-label={`删除工作流：${name}`}
                      title={`删除工作流：${name}`}
                      disabled={editorStates[workflow.id]?.busy}
                      onClick={(event) => {
                        deleteTrigger.current = event.currentTarget;
                        setDeleteTarget(workflow);
                      }}
                    >
                      <Icon name="trash3" size={13} />
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                className="studio-workflow-link is-new"
                onClick={(event) => openNewWorkflow(event.currentTarget)}
              >
                <Icon name="plus-lg" size={12} />
                <span className="studio-workflow-name">新建工作流</span>
              </button>
            </div>
          )}
          {navItems.map((item) => (
            <button
              key={item.view}
              type="button"
              className="studio-nav-item"
              aria-label={iconsOnly ? item.label : undefined}
              aria-current={view === item.view ? 'page' : undefined}
              title={item.label}
              onClick={() => goPage(item.view)}
            >
              <Icon name={item.icon} size={16} />
              {!iconsOnly && <span className="studio-nav-label">{item.label}</span>}
            </button>
          ))}
        </nav>
        <div className="studio-side-footer">
          <button
            type="button"
            className="studio-nav-item"
            title={
              closing
                ? '正在关闭…'
                : desktop
                  ? '处理草稿并释放编辑会话后关闭工程，返回欢迎页'
                  : '返回欢迎页'
            }
            disabled={closing}
            onClick={(event) => {
              if (drawer) setDrawer(false);
              requestProjectClose(drawer ? navButton.current : event.currentTarget);
            }}
          >
            <Icon name="arrow-left" size={16} />
            {!iconsOnly && (
              <span className="studio-nav-label">
                {closing ? '正在关闭…' : desktop ? '关闭工程' : '返回欢迎页'}
              </span>
            )}
          </button>
        </div>
        {!iconsOnly && !narrow && (
          <PanelResize
            panel={sidebar}
            side="right"
            label="调整侧栏宽度"
            controls="studio-sidebar"
            className="studio-side-resize"
            widthProperty="--studio-side-width"
            minWidth={180}
            maxWidth={360}
            collapse={{
              distance: OVERDRAG_COLLAPSE_DISTANCE,
              onCollapse: collapseSidebarByDrag,
            }}
          />
        )}
      </aside>
      <div className="studio-main" inert={drawer}>
        <header className="studio-topbar">
          {narrow && (
            <button
              ref={navButton}
              type="button"
              className="studio-icon-btn"
              aria-label="打开导航"
              aria-expanded={drawer}
              aria-controls="studio-sidebar"
              onClick={() => setDrawer(true)}
            >
              <Icon name="list" size={17} />
            </button>
          )}
          <div className="studio-titles">
            {desktop ? (
              !project && <span className="studio-desktop-loading">正在读取工程…</span>
            ) : (
              <h1 title={project?.name}>{project?.name ?? '正在读取工程…'}</h1>
            )}
            {project && (
              <code className="studio-path" title={project.path}>
                {project.path}
              </code>
            )}
          </div>
          {project && project.missing.length > 0 && (
            <div className="studio-top-actions">
              <button
                type="button"
                className="proj-btn studio-missing"
                title="查看缺失依赖"
                onClick={() => goPage('settings')}
              >
                <Icon name="exclamation-triangle" size={13} /> 缺失 {project.missing.length} 项
              </button>
            </div>
          )}
        </header>
        {leaseState === 'lost' && (
          <div className="proj-alert proj-inline-alert" role="alert">
            <span>
              {leaseError || '工程已被其他会话占用，当前更改已保留但禁止保存。'}
            </span>
            <button type="button" className="proj-btn" onClick={retryLease}>
              重新取得工程锁
            </button>
          </div>
        )}
        {workspaceView && project && (
          <div className="studio-actionbar">
            <div className="studio-tabbar">
              {view !== 'run' && (
                <div className="studio-menu-wrap" ref={menuWrap}>
                  <button
                    ref={menuButton}
                    type="button"
                    className="proj-btn"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={() => setMenuOpen((open) => !open)}
                  >
                    <Icon name="list" size={14} /> 菜单 <Icon name="chevron-down" size={11} />
                  </button>
                  {menuOpen && (
                    <div className="studio-menu" role="menu" aria-label="菜单">
                      <button
                        type="button"
                        role="menuitem"
                        className="studio-menu-item"
                        disabled={!activeWorkflow}
                        onClick={() => {
                          setMenuOpen(false);
                          renameActive();
                        }}
                      >
                        <Icon name="pencil-square" size={13} /> 重命名当前工作流
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="studio-menu-item"
                        disabled={!activeWorkflow}
                        onClick={() => {
                          setMenuOpen(false);
                          actionsRef.current.get(activeId ?? '')?.openCopy();
                        }}
                      >
                        <Icon name="copy" size={13} /> 另存当前工作流为副本
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="studio-menu-item"
                        disabled={!activeWorkflow}
                        onClick={() => {
                          setMenuOpen(false);
                          void actionsRef.current.get(activeId ?? '')?.save('check');
                        }}
                      >
                        <Icon name="check-lg" size={13} /> 校验当前工作流
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="studio-menu-item"
                        disabled={!activeId}
                        onClick={() => {
                          setMenuOpen(false);
                          if (activeId) requestCloseTab(activeId, menuButton.current);
                        }}
                      >
                        <Icon name="x-lg" size={13} /> 关闭当前标签
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="studio-menu-item danger"
                        disabled={!activeWorkflow || activeState?.busy}
                        onClick={() => {
                          setMenuOpen(false);
                          deleteTrigger.current = menuButton.current;
                          setDeleteTarget(activeWorkflow);
                        }}
                      >
                        <Icon name="trash3" size={13} /> 删除当前工作流
                      </button>
                    </div>
                  )}
                </div>
              )}
              <div className="studio-tabs" role="tablist" aria-label="打开的工作流" onKeyDown={onTabKeys}>
                {openTabs.map((id) => {
                  const workflow = workflowsById.get(id);
                  if (!workflow) return null;
                  const active = id === activeId;
                  const name = editorStates[id]?.draft.name ?? workflow.value.name;
                  const dirtyTab = dirtyFor(id);
                  return (
                    <div className={'studio-tab' + (active ? ' is-active' : '')} key={id}>
                      <button
                        type="button"
                        role="tab"
                        id={'studio-tab-' + id}
                        aria-selected={active}
                        aria-controls="studio-editor-panel"
                        tabIndex={active ? 0 : -1}
                        className="studio-tab-main"
                        onPointerDown={(event) => startTabDrag(event, (to) => {
                          setOpenTabs((current) => {
                            if (!current.includes(id)) return current;
                            const next = current.filter((item) => item !== id);
                            next.splice(to, 0, id);
                            return next;
                          });
                        })}
                        title={name + (dirtyTab ? ' · 有未保存的更改' : '')}
                        onClick={() => {
                          if (view === 'run' || id !== activeId) openWorkflow(id);
                        }}
                      >
                        <Icon name="diagram-3" size={13} />
                        <span className="studio-tab-name">{name}</span>
                        {dirtyTab && <span className="studio-dirty-dot" aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        className="studio-tab-close"
                        aria-label={`关闭标签：${name}`}
                        title="关闭标签（保留工作流文件）"
                        onClick={(event) => requestCloseTab(id, event.currentTarget)}
                      >
                        <Icon name="x-lg" size={11} />
                      </button>
                    </div>
                  );
                })}
                {!openTabs.length && <span className="studio-tabs-empty">没有打开的工作流标签</span>}
              </div>
            </div>
            {view === 'run' ? (
              <div className="studio-actions studio-run-actions">
                <span className="proj-badge studio-run-mode">
                  <Icon name="play-fill" size={11} /> 运行视图
                </span>
                <button
                  type="button"
                  className="proj-btn"
                  disabled={!activeId}
                  title="回到该工作流的编辑草稿；在途运行不会被停止"
                  onClick={() => activeId && openWorkflow(activeId)}
                >
                  <Icon name="pencil-square" size={13} /> 编辑当前工作流
                </button>
                <button type="button" className="proj-btn" onClick={() => goPage('runs')}>
                  <Icon name="clock-history" size={13} /> 运行历史
                </button>
              </div>
            ) : (
            <div className="studio-actions">
              <button
                type="button"
                className="proj-btn"
                disabled={!activeState || !activeState.canUndo || activeState.busy}
                aria-label="撤销"
                title="撤销（Ctrl / ⌘ + Z）"
                onClick={() => actionsRef.current.get(activeId ?? '')?.undo()}
              >
                <Icon name="arrow-counterclockwise" size={14} />
              </button>
              <button
                type="button"
                className="proj-btn"
                disabled={!activeState || !activeState.canRedo || activeState.busy}
                aria-label="重做"
                title="重做（Ctrl / ⌘ + Shift + Z）"
                onClick={() => actionsRef.current.get(activeId ?? '')?.redo()}
              >
                <Icon name="arrow-clockwise" size={14} />
              </button>
              <button
                type="button"
                className="proj-btn primary"
                disabled={!activeWorkflow || !activeState || activeState.busy}
                title="保存当前工作流"
                onClick={() => void actionsRef.current.get(activeId ?? '')?.save('save')}
              >
                <Icon name="check-lg" size={13} /> {activeState?.dirty ? '保存*' : '保存'}
              </button>
              <button
                type="button"
                className="proj-btn"
                disabled={!latestRunForActive}
                hidden={!latestRunForActive}
                title="在同一标签查看当前工作流最近一次运行"
                onClick={() => latestRunForActive && openRun(latestRunForActive.id)}
              >
                <Icon name="clock-history" size={13} /> 最近运行
              </button>
              <button
                ref={runTrigger}
                type="button"
                className="proj-btn studio-run-btn"
                disabled={!activeWorkflow || !activeState || activeState.busy}
                title={activeState?.dirty ? '保存当前工作流并打开运行表单' : '打开运行表单'}
                onClick={(event) => openRunDialog(event.currentTarget)}
              >
                <Icon name="play-fill" size={13} /> {activeState?.dirty ? '保存并运行' : '运行'}
              </button>
            </div>
            )}
          </div>
        )}
        <div className="studio-content">
          {!project ? (
            !projectError ? (
              <p className="studio-state" role="status">
                正在读取工程…
              </p>
            ) : (
              <div className="studio-state">
                <h2>无法打开工程</h2>
                <p className="proj-alert" role="alert">
                  {projectError}
                </p>
                <div className="studio-state-actions">
                  <button
                    type="button"
                    className="proj-btn"
                    onClick={() => {
                      setProjectError('');
                      void loadProject().catch((error) => {
                        setProjectError(describeProjectError(error, 'open'));
                      });
                    }}
                  >
                    重试
                  </button>
                  <button type="button" className="proj-btn" onClick={onWelcome}>
                    返回欢迎页
                  </button>
                </div>
              </div>
            )
          ) : (
            <>
              <section
                className="studio-workspace"
                id="studio-editor-panel"
                role="tabpanel"
                aria-labelledby={activeId ? 'studio-tab-' + activeId : undefined}
                hidden={!workspaceView}
              >
                <div className="studio-workarea">
                  <div className="studio-canvas-area">
                    <div className="studio-editor-pane" hidden={view === 'run'}>
                    {!resources && !resourcesError ? (
                      <p className="studio-state" role="status">
                        正在读取节点目录与本机资源…
                      </p>
                    ) : resourcesError ? (
                      <div className="studio-state">
                        <h2>无法进入编辑器</h2>
                        <p className="proj-alert" role="alert">
                          {resourcesError}
                        </p>
                        <div className="studio-state-actions">
                          <button type="button" className="proj-btn" onClick={() => void reloadResources()}>
                            重试
                          </button>
                        </div>
                      </div>
                    ) : openTabs.length && resources ? (
                      <div className="studio-canvas-stack">
                        {openTabs.map((id) => {
                          const workflow = workflowsById.get(id);
                          if (!workflow) return null;
                          const active = id === activeId;
                          return (
                            <div
                              key={id}
                              className="studio-tab-pane main"
                              data-editor-pane={id}
                              hidden={!active}
                            >
                              <Editor
                                key={id + ':' + (reloads[id] ?? 0)}
                                initial={workflow}
                                catalog={catalog!}
                                types={nodeTypes!}
                                project={editorProjectFor(workflow)}
                                embedded
                                visible={active}
                                active={active}
                                pane={id}
                                onState={(state) => updateEditorState(id, state)}
                                bindActions={bindActionsFor(id)}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="studio-state">
                        <h2>
                          {project.workflows.length ? '没有打开的工作流标签' : '这个工程还没有工作流'}
                        </h2>
                        <p>
                          {project.workflows.length
                            ? '从左侧“工作流”列表打开一个标签；关闭标签不会删除工作流文件。'
                            : '新建一个空白工作流，然后在画布中添加节点并保存。'}
                        </p>
                        <div className="studio-state-actions">
                          {project.workflows.length > 0 && (
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={() => openWorkflow(project.workflows[0].id)}
                            >
                              打开首个工作流
                            </button>
                          )}
                          <button
                            type="button"
                            className="proj-btn primary"
                            onClick={(event) => openNewWorkflow(event.currentTarget)}
                          >
                            <Icon name="plus-lg" size={14} /> 新建工作流
                          </button>
                        </div>
                      </div>
                    )}
                    <NodeCard
                      collapsed={cardCollapsed}
                      tab={cardTab}
                      project={project}
                      catalog={catalog}
                      types={nodeTypes}
                      state={activeState}
                      actions={activeId ? actionsRef.current.get(activeId) : undefined}
                      panelRef={card}
                      onTab={updateCardTab}
                      onCollapse={() => updateCardCollapsed(true)}
                    />
                    {cardCollapsed && (
                      <button
                        type="button"
                        className="studio-card-restore"
                        aria-label="展开右侧卡片"
                        title="展开右侧卡片"
                        onClick={() => updateCardCollapsed(false)}
                      >
                        <Icon name="chevron-left" size={14} /> 卡片
                      </button>
                    )}
                    </div>
                    {view === 'run' && runId && (
                      <div className="studio-run-pane">
                        <RunView
                          projectId={projectId}
                          runId={runId}
                          nodes={nodeTypes}
                          focus={runFocus}
                          onEdit={editRunWorkflow}
                          onOpenHistory={() => goPage('runs')}
                          onOpenRun={(id) => openRun(id)}
                          onSavedModule={reloadProject}
                          onSnapshot={handleRunSnapshot}
                          onRunChanged={refreshRuns}
                        />
                      </div>
                    )}
                  </div>
                </div>
                {bottomCollapsed ? (
                  <div className="studio-bottom-strip">
                    <button type="button" className="proj-btn" onClick={() => updateBottomCollapsed(false)}>
                      <Icon name="chevron-up" size={13} /> 展开底部面板
                    </button>
                    <span className="studio-bottom-strip-tab">
                      {bottomTabs.find((item) => item.id === bottomTab)?.label ?? '运行日志'}
                    </span>
                    <button
                      type="button"
                      className="studio-bottom-strip-pending"
                      title="展开底部面板并查看待处理事项"
                      onClick={() => {
                        updateBottomCollapsed(false);
                        updateBottomTab('pending');
                      }}
                    >
                      {pending > 0 ? `待处理 ${pending}` : '无待处理'}
                    </button>
                  </div>
                ) : (
                  <BottomPanel
                    project={project}
                    projectId={projectId}
                    nodes={nodeTypes}
                    tab={bottomTab}
                    onTab={updateBottomTab}
                    onCollapse={() => updateBottomCollapsed(true)}
                    onOpenPage={goPage}
                    run={currentRunSnapshot}
                    validation={view === 'workflow' ? activeState?.validation : undefined}
                    onFocusRun={focusRun}
                  />
                )}
              </section>
              {view === 'models' && (
                <ModelLibrary
                  project={project}
                  catalog={catalog}
                  resourcesError={resourcesError}
                  onReloadResources={reloadResources}
                  onReloadProject={reloadProject}
                  onProjectUpdate={(next) => setProject(next)}
                />
              )}
              {view === 'agents' && (
                <AgentLibrary project={project} catalog={catalog} onReloadProject={reloadProject} />
              )}
              {view === 'tools' && <ToolLibrary projectId={projectId} />}
              {view === 'modules' && (
                <ModuleLibrary
                  project={project}
                  catalog={catalog}
                  types={nodeTypes}
                  onReloadProject={reloadProject}
                />
              )}
              {view === 'runs' && (
                <RunHistory
                  projectId={projectId}
                  workflows={project.workflows}
                  onOpenRun={openRun}
                  onOpenWorkflow={goWorkflow}
                />
              )}
              {view === 'settings' && (
                <ProjectSettings
                  projectId={projectId}
                  project={project}
                  catalog={catalog}
                  tools={nodeTypes?.tools}
                  onProjectUpdate={(next) => setProject(next)}
                  onReloadProject={reloadProject}
                  onReloadResources={reloadResources}
                  onOpenPage={goPage}
                />
              )}
            </>
          )}
        </div>
      </div>
      {guard && (
        <UnsavedDialog
          trigger={guardTrigger}
          workflowName={guardName}
          message={
            guard.kind === 'project'
              ? `有 ${guard.dirtyIds.length} 个标签包含未保存的更改。保存后继续，或放弃全部更改。`
              : undefined
          }
          onSave={async () => {
            if (guard.kind === 'tab') {
              const id = guard.workflowId;
              const ok = (await actionsRef.current.get(id)?.save('save')) ?? false;
              if (!ok) {
                setGuard(undefined);
                if (id !== activeId) onNavigate(projectHash(projectId, id));
                return false;
              }
              setGuard(undefined);
              closeTabNow(id);
              return true;
            }
            for (const id of guard.dirtyIds) {
              const name =
                editorStatesRef.current[id]?.draft.name ?? workflowsById.get(id)?.value.name ?? id;
              let ok = false;
              try {
                ok = (await actionsRef.current.get(id)?.save('save')) ?? false;
              } catch {
                ok = false;
              }
              if (!ok) {
                if (id !== activeId || view !== 'workflow') onNavigate(projectHash(projectId, id));
                // 保存失败或版本冲突：保留确认弹窗与草稿，定位首个失败标签，等待用户处理。
                throw Error(`保存“${name}”失败或版本冲突，草稿已保留；请取消后处理后再关闭工程。`);
              }
            }
            setGuard(undefined);
            await closeProject();
            return true;
          }}
          onDiscard={() => {
            const target = guard;
            setGuard(undefined);
            if (target.kind === 'tab') closeTabNow(target.workflowId);
            else void closeProject();
          }}
          onCancel={() => setGuard(undefined)}
        />
      )}
      {closeState && (
        <ProjectCloseDialog
          trigger={closeTrigger}
          state={closeState}
          onBack={() => setCloseState(undefined)}
          onContinue={() => void closeProject(true)}
          onRetry={() => void closeProject()}
        />
      )}
      {deleteTarget && (
        <DeleteWorkflowDialog
          trigger={deleteTrigger}
          name={editorStates[deleteTarget.id]?.draft.name ?? deleteTarget.value.name}
          savedName={deleteTarget.value.name}
          dirty={dirtyFor(deleteTarget.id)}
          onClose={() => setDeleteTarget(undefined)}
          onDelete={async () => {
            const { id, version } = deleteTarget;
            await projects.removeWorkflow(projectId, id, version);
            setProject((current) => current && {
              ...current,
              workflows: current.workflows.filter((workflow) => workflow.id !== id),
            });
            closeTabNow(id, view === 'workflow');
            void reloadProject().catch(() => undefined);
          }}
        />
      )}
      {nameDialog && (
        <NewWorkflowDialog
          trigger={newWorkflowTrigger}
          defaultName={newWorkflowDefault}
          onClose={() => setNameDialog(undefined)}
          mode={nameDialog}
          onSubmitName={nameDialog === 'create' ? createWorkflow : async (name) => {
            if (activeId && name !== newWorkflowDefault) actionsRef.current.get(activeId)?.rename(name);
          }}
        />
      )}
      {runOpen && activeWorkflow && (
        <RunDialog
          projectId={projectId}
          workflow={activeWorkflow}
          trigger={runTrigger}
          onClose={() => setRunOpen(false)}
          onLocate={(message) => {
            setRunOpen(false);
            actionsRef.current.get(activeWorkflow.id)?.locate(message);
          }}
          onStarted={(started) => {
            setRunOpen(false);
            setRunFocus(null);
            void reloadProject().catch(() => undefined);
            onNavigate(projectRunHash(projectId, started));
          }}
        />
      )}
    </div>
  );
}
