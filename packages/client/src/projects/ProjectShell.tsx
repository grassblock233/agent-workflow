import { useErrorToast, useSuccessToast } from '../primitives/SuccessToasts';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import type {
  Catalog,
  Interaction,
  Node as GraphNode,
  ProjectInfo,
  ProjectRun,
  PublicFrame,
  Resource,
  Workflow,
} from '@weave/contracts';
import { api, type NodeCatalog } from '../api/index';
import { supervisorTitle, teamNodes } from '../workflow/teamNodes';
import { libraryApi, workflowTemplateApi } from '../api/library';
import { projects } from '../api/projects';
import AgentLibrary from '../library/AgentLibrary';
import ToolLibrary from '../library/ToolLibrary';
import BottomPanel, { type BottomTab } from './BottomPanel';
import WorkflowTemplates from '../library/WorkflowTemplates';
import ModelSettings from '../library/ModelSettings';
import { dependencyRepair, type RepairTarget } from './dependencyRepair';
import ModuleLibrary from '../library/ModuleLibrary';
import ModuleEditor, { type ModuleEditorHandle, type ModuleSelection } from '../library/ModuleEditor';
import SideCard, { cardTabs, type CardTab, type TeamCardProps } from './SideCard';
import Canvas, {type CanvasProps,layerLayout} from '../workflow/Canvas';
import CanvasBar from '../workflow/CanvasBar';
import { layerPath } from '../shared/frames';
import { place, subgraph } from '../workflow/graph';
import { expand, flatten, overview, type OverviewItem, type OverviewSource } from '../workflow/overview';
import { pathKey, type OverviewState, type OverviewView } from '../workflow/WorkflowOverview';
import TeamWorkspace, { type TeamCrumb } from '../run/TeamWorkspace';
import type { TeamSideContext } from '../run/TeamInspector';
import {
  buildTeamGraphModel,
  findTeamBoard,
  frameAtDraftPath,
  resolveTeamSelection,
  selectedTeamEdge,
  selectedTeamNode,
  type TeamSource,
  type TeamViewState,
} from '../run/teamLogic';
import type { CanvasMemory } from '../workflow/viewport';
import PendingInteraction from '../approval/PendingInteraction';
import { ShellApproval } from '../approval/ShellApproval';
import QuestionCard, { questionCardKey } from '../approval/QuestionCard';
import {
  dismissKey,
  questionHead,
  questionQueue,
  type QuestionItem,
} from '../approval/questionQueue';
import { startSortDrag } from './sortDrag';
import ProjectSettings from '../library/ProjectSettings';
import RunHistory from '../library/RunHistory';
import {manualSkills,SkillChoices,type Choice} from '../run/SkillChoices';
import type {SkillSelection} from '@weave/contracts';
import { useRunSnapshot } from '../run/useRunSnapshot';
import { activeDiscussion, findSlotByNode, frameTrail, resolveRunFocus, runFrames } from '../run/runLogic';
import type { RunFocus, RunSnapshot } from '../run/types';
import Editor, {
  blank,
  type EditorActions,
  type EditorProject,
  type EditorState,
} from '../workflow/Editor';
import { lastRunStatuses, nodeStatuses, type NodeOverlay } from '../workflow/nodeStatus';
import Icon from '../primitives/Icon';
import PanelResize from '../layout/PanelResize';
import NewWorkflowDialog from './NewWorkflowDialog';
import DeleteWorkflowDialog from './DeleteWorkflowDialog';
import ProjectMenu, { SettingsDialog, type SettingsPage } from './ProjectMenu';
import ProjectCloseDialog from './ProjectCloseDialog';
import UnsavedDialog from './UnsavedDialog';
import RetryDialog from './RetryDialog';
import {
  currentProjectModules,
  resolveProjectModuleTarget,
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
  restoreWorkflowTabs,
  simpleError,
  type ProjectPageView,
  type ProjectView,
} from './logic';
import {
  canControlRun,
  isActivePhase,
  isRecordedLiveSnapshot,
  isTerminalRunStatus,
  modeOf,
  resolveRunLink,
  resolveWorkflowRun,
  runPhase,
  workflowRunBadge,
  workflowRunBadgeText,
  type RunPhase,
  type WorkbenchMode,
} from './runBinding';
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

/** Read-only view of an ended run inside the same workbench canvas. */
type SnapshotContext = {
  runId: string;
};

type RunViewState = {
  runId?: string;
  frameId?: string;
  inline?:string[];
  selected?: string;
  edge?: number;
  /** Independent team-subgraph position; parent selected/edge stay untouched. */
  team?: TeamViewState;
};

type PendingFocus = {
  runId: string;
  workflowId?: string;
  focus: RunFocus;
  mode: 'run' | 'snapshot';
};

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

function readIdOrder(name: string): string[] {
  try {
    const saved: unknown = JSON.parse(readPref(name) ?? 'null');
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

const narrowQuery = '(max-width: 1100px)';
const isNarrow = () => typeof window !== 'undefined' && window.matchMedia(narrowQuery).matches;

const navItems = [
  { view: 'templates', label: '工作流模板库', icon: 'collection' },
  { view: 'agents', label: 'Agent 节点库', icon: 'person' },
  { view: 'tools', label: '能力库', icon: 'wrench' },
  { view: 'modules', label: '模块库', icon: 'boxes' },
  { view: 'runs', label: '运行历史', icon: 'clock-history' },
] as const;

const bottomTabValues: BottomTab[] = ['pending', 'issues'];

const activeRunStatusIcon = (status: string | undefined) =>
  status === 'waiting' || status === 'paused' || status === 'pausing'
    ? ('hourglass-split' as const)
    : status === 'cancelling'
      ? ('hourglass-split' as const)
      : ('arrow-repeat' as const);

function runEnterMessage(slot: { status: string; reason?: string } | undefined): string {
  if (!slot) return '该节点尚未在本轮执行中出现，执行子图尚未生成。';
  if (slot.status === 'pending') return '该节点尚未到达，执行子图尚未生成。';
  if (slot.status === 'waiting' || slot.status === 'paused')
    return '该节点正在等待' + (slot.reason ? '：' + slot.reason : '') + '，执行子图尚未生成。';
  if (slot.status === 'failed' || slot.status === 'blocked')
    return (
      '该节点' + (slot.status === 'failed' ? '执行失败' : '已阻塞') + (slot.reason ? '：' + slot.reason : '') +
      '，没有可展开的执行子图。'
    );
  return '该节点没有执行子图。';
}

function isSupervisorNode(node: GraphNode | undefined): boolean {
  return !!node && node.type === 'agent' && node.config?.mode === 'supervisor';
}

export default function ProjectShell({
  projectId,
  workflowId,
  view: routeView,
  runId,
  onNavigate,
  onWelcome,
  desktop = false,
  focusRequest,
  onRegisterCommands,
  onShellState,
}: Props) {
  const settingsRoute = routeView === 'settings' || routeView === 'models';
  const view = settingsRoute ? 'workflow' : routeView;
  const [settings, setSettings] = useState<SettingsPage>();
  const [repair, setRepair] = useState<RepairTarget>();
  const settingsTrigger = useRef<HTMLElement | null>(null);
  const [project, setProject] = useState<ProjectInfo>();
  const [projectError, setProjectError] = useState('');
  const [leaseState, setLeaseState] = useState<'idle' | 'active' | 'lost' | 'unsupported'>('idle');
  const [leaseError, setLeaseError] = useState('');
  const [resources, setResources] = useState<Resources>();
  const [resourcesError, setResourcesError] = useState('');
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const openTabsRef = useRef(openTabs);
  openTabsRef.current = openTabs;
  const tabOrderKey = 'tabOrder.' + projectId;
  const [editorStates, setEditorStates] = useState<Record<string, EditorState>>({});
  const [reloads, setReloads] = useState<Record<string, number>>({});
  const [guard, setGuard] = useState<Guard>();
  const [closing, setClosing] = useState(false);
  const [closeState, setCloseState] = useState<
    { phase: 'busy'; activeRuns: number; pending: number } | { phase: 'failed'; message: string }
  >();
  const [initialTemplate, setInitialTemplate] = useState('');
  const [nameDialog, setNameDialog] = useState<'create' | 'rename'>();
  const [templateSource, setTemplateSource] = useState<Workflow>();
  const [deleteTarget, setDeleteTarget] = useState<Resource<Workflow>>();
  const [newWorkflowDefault, setNewWorkflowDefault] = useState('新工作流');
  const [menuOpen, setMenuOpen] = useState(false);
  const [narrow, setNarrow] = useState(isNarrow);
  const [drawerOpen, setDrawer] = useState(false);
  const drawer = narrow && drawerOpen;
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readPref('sidebar') === 'icons');
  const workflowOrderKey = 'workflowOrder.' + projectId;
  const [workflowOrder, setWorkflowOrder] = useState(() => readIdOrder(workflowOrderKey));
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
    if (saved === 'logs' || saved === 'agents') return 'pending';
    return bottomTabValues.includes(saved as BottomTab) ? (saved as BottomTab) : 'pending';
  });

  // Unified workbench state.
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const [awaitingSummary, setAwaitingSummary] = useState<Record<string, string>>({});
  const launchVersion = useRef(0);
  const [skillPrompt,setSkillPrompt]=useState<{workflowId:string;choices:Choice[];error?:string}>();
  const [starting, setStarting] = useState<string>();
  const [cancelling, setCancelling] = useState<string>();
  const [controlling, setControlling] = useState<string>();
  const [recovery, setRecovery] = useState<Awaited<ReturnType<typeof projects.runRecovery>>>();
  const [overviews,setOverviews]=useState<Record<string,OverviewState|undefined>>({});
  const [snapshot, setSnapshot] = useState<SnapshotContext>();
  const [snapshotView, setSnapshotView] = useState<RunViewState>({});
  const [runViews, setRunViews] = useState<Record<string, RunViewState>>({});
  const [pendingFocus, setPendingFocus] = useState<PendingFocus>();
  const [pendingTarget, setPendingTarget] = useState<{ runId: string; interactionId: string }>();
  const [dismissedQuestions, setDismissedQuestions] = useState<Record<string, true>>(() => {
    try {
      const raw = sessionStorage.getItem('weave.questionDismissed');
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, true>)
        : {};
    } catch {
      return {};
    }
  });
  const notify = useSuccessToast();
  const report = useErrorToast();
  const [gitRefreshKey, setGitRefreshKey] = useState(0);
  const [retrySnapshot, setRetrySnapshot] = useState(0);

  const tabsInitialized = useRef(false);
  const closingRef = useRef(false);
  const guardTrigger = useRef<HTMLElement | null>(null);
  const closeTrigger = useRef<HTMLElement | null>(null);
  const newWorkflowTrigger = useRef<HTMLElement | null>(null);
  const menuButton = useRef<HTMLButtonElement | null>(null);
  const deleteTrigger = useRef<HTMLElement | null>(null);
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
  const handledRun = useRef<string | undefined>(undefined);
  const appliedFocusAt = useRef<number | undefined>(undefined);
  const leaseKeeper = useRef<ProjectLeaseKeeper | undefined>(undefined);
  const commandHandlerRef = useRef<DesktopCommandHandler | undefined>(undefined);
  const editorStatesRef = useRef(editorStates);
  editorStatesRef.current = editorStates;
  const cardTabRef = useRef(cardTab);
  cardTabRef.current = cardTab;
  const cardCollapsedRef = useRef(cardCollapsed);
  cardCollapsedRef.current = cardCollapsed;
  const previousSnapshotStatus = useRef<string | undefined>(undefined);
  /** Per-team-generation canvas viewports, kept while the team panel is hidden or closed. */
  const teamMemoryRef = useRef(new Map<string, CanvasMemory>());

  const loadProject = useCallback(
    async (signal?: AbortSignal) => {
      const version = launchVersion.current;
      const result = await projects.get(projectId, signal);
      if (!signal?.aborted && version === launchVersion.current) {
        setProject(result);
        setProjectError('');
        if (!tabsInitialized.current) {
          tabsInitialized.current = true;
          const saved = restoreWorkflowTabs(result, readPref(tabOrderKey));
          lastActive.current = saved.active;
          setOpenTabs(saved.tabs);
        }
      }
      return result;
    },
    [projectId, tabOrderKey],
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
  // workflow tab badges, pending counts, bindings and history fresh without reloading files.
  const refreshRuns = useCallback(async () => {
    const version = launchVersion.current;
    try {
      const runs = await projects.runs(projectId);
      if (version !== launchVersion.current) return;
      setProject((current) => (current ? { ...current, runs } : current));
    } catch {
      // Polling is best-effort; snapshots and history report their own errors.
    }
  }, [projectId]);

  const fetchResources = useCallback(async (signal?: AbortSignal) => {
    try {
      const [catalog, types, library] = await Promise.all([api.catalog(), api.nodes(),libraryApi.modules(projectId,signal)]);
      for(const entry of library) {
        if(entry.scope!=='builtin'||entry.kind!=='composite')continue;
        const defaults=entry.definition?.graph?{kind:'composite',sourceId:entry.id,graph:entry.definition.graph}:
          {kind:'atomic',name:entry.id,host:entry.id==='review-panel'?'requirements-reviewer':'facilitator',minSpeakers:entry.id==='review-panel'?2:1};
        types.nodes.push({type:'module',name:entry.id,title:entry.name,version:1,inputs:entry.inputs??{},outputs:entry.outputs??{},defaults});
      }
      if (!signal?.aborted) {
        setResources({ catalog, types });
        setResourcesError('');
      }
    } catch (error) {
      if (!signal?.aborted) setResourcesError(simpleError(error, '无法读取节点目录与本机资源，请重试。'));
    }
  }, [projectId]);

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
      if (workflowId && ids.has(workflowId) && !next.includes(workflowId)) {
        return [...next, workflowId];
      }
      return next.length === previous.length ? previous : next;
    });
  }, [project, workflowId]);

  // Per-workflow bindings: prefer an active local run, otherwise keep the confirmed/last run.
  useEffect(() => {
    if (!project) return;
    // A save or poll can return a pre-launch list after the start request succeeds.
    const pending = Object.entries(awaitingSummary).filter(([workflowId, id]) =>
      project.workflows.some((workflow) => workflow.id === workflowId) &&
      !project.runs.some((run) => run.id === id),
    );
    if (pending.length !== Object.keys(awaitingSummary).length) {
      setAwaitingSummary(Object.fromEntries(pending));
    }
    setBindings((previous) => {
      let changed = false;
      const next = { ...previous };
      const ids = new Set(project.workflows.map((workflow) => workflow.id));
      for (const id of Object.keys(next))
        if (!ids.has(id)) {
          delete next[id];
          changed = true;
        }
      for (const workflow of project.workflows) {
        if (pending.some(([id, runId]) => id === workflow.id && previous[id] === runId)) continue;
        const resolved = resolveWorkflowRun(
          project.runs,
          workflow.id,
          previous[workflow.id] ? { runId: previous[workflow.id] } : undefined,
        );
        const id = resolved.kind === 'none' ? undefined : resolved.run.id;
        if (id && next[workflow.id] !== id) {
          next[workflow.id] = id;
          changed = true;
        } else if (!id && next[workflow.id]) {
          delete next[workflow.id];
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [project, awaitingSummary]);

  const watchingRuns = Object.keys(awaitingSummary).length > 0 || !!project?.runs.some(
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
    if (view === 'runs' || runId) void refreshRuns();
  }, [view, runId, refreshRuns]);


  useEffect(() => {
    if (!drawer) return;
    const element = sidebar.current;
    const opener = navButton.current;
    element?.querySelector<HTMLElement>('button')?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (element?.querySelector('dialog[open], .project-menu')) return;
      setDrawer(false);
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

  useEffect(() => {
    try {
      sessionStorage.setItem('weave.questionDismissed', JSON.stringify(dismissedQuestions));
    } catch {
      // Dismissal memory is a convenience; the card still works without storage.
    }
  }, [dismissedQuestions]);

  // ---- derived project/catalog state -------------------------------------------------
  const workflowsById = useMemo(
    () => new Map((project?.workflows ?? []).map((workflow) => [workflow.id, workflow])),
    [project],
  );
  const sidebarWorkflows = useMemo(() => {
    const ranks = new Map(workflowOrder.map((id, index) => [id, index]));
    return [...workflowsById.values()].sort((left, right) =>
      (ranks.get(left.id) ?? ranks.size) - (ranks.get(right.id) ?? ranks.size) ||
      (left.createdAt ?? '').localeCompare(right.createdAt ?? '') ||
      left.id.localeCompare(right.id),
    );
  }, [workflowOrder, workflowsById]);

  function workflowDisplayName(workflow: Resource<Workflow>) {
    return editorStates[workflow.id]?.draft.name ?? workflow.value.name;
  }

  function moveSidebarWorkflow(id: string, to: number) {
    const order = sidebarWorkflows.map((workflow) => workflow.id);
    const from = order.indexOf(id);
    if (from === -1 || to === from || to < 0 || to >= order.length) return;
    order.splice(from, 1);
    order.splice(to, 0, id);
    setWorkflowOrder(order);
    writePref(workflowOrderKey, JSON.stringify(order));
  }

  const catalog = useMemo(
    () => (resources && project ? mergeProjectCatalog(resources.catalog, project) : resources?.catalog),
    [resources, project],
  );
  const projectModules = useMemo(() => (project ? currentProjectModules(project) : []), [project]);
  const nodeTypes = useMemo(
    () =>
      resources
        ? {
            ...resources.types,
            agents: catalog?.['agent-templates'] ?? [],
            workspace: catalog?.workspaces.find(row => row.id === projectId)?.value,
            projectWorkflows: project?.workflows,
            projectModules,
            nodes: [...withProjectModuleTypes(resources.types.nodes, projectModules),...teamNodes,
              {type:'agent' as const,name:'judge',title:'判断 Agent',version:1,inputs:{value:'String'},outputs:{yes:'String?',no:'String?'}}],
          }
        : undefined,
    [resources, catalog, project?.workflows, projectModules, projectId],
  );
  const activeId =
    workflowId && openTabs.includes(workflowId)
      ? workflowId
      : lastActive.current && openTabs.includes(lastActive.current)
        ? lastActive.current
        : openTabs[0];
  const activeWorkflow = activeId ? workflowsById.get(activeId) : undefined;
  const tabsReady = !!project && tabsInitialized.current;
  useEffect(() => {
    if (!tabsReady) return;
    lastActive.current = activeId;
    writePref(tabOrderKey, JSON.stringify({ tabs: openTabs, active: activeId }));
  }, [tabsReady, tabOrderKey, openTabs, activeId]);
  const activeEditor = useRef(activeId);
  activeEditor.current = activeId;
  const activeState = activeId ? editorStates[activeId] : undefined;
  const workspaceView = view === 'workflow' || (view === 'runs' && !!snapshot);
  const [editingAgent, setEditingAgent] = useState(false);
  const [moduleSelection, setModuleSelection] = useState<ModuleSelection>();
  const moduleEditor = useRef<ModuleEditorHandle>(null);
  const editingModule = view === 'modules' && !!moduleSelection;

  // ---- run binding, streams and mode -------------------------------------------------
  const boundRunId = activeId ? bindings[activeId] : undefined;
  const boundSummary = boundRunId ? project?.runs.find((run) => run.id === boundRunId) : undefined;
  const activeStream = useRunSnapshot(projectId, boundRunId, {
    enabled: !!boundRunId,
    live: true,
  });
  const snapshotStream = useRunSnapshot(projectId, snapshot?.runId, {
    enabled: !!snapshot,
    live: false,
    refreshKey: retrySnapshot,
  });
  const activeStreamView: RunSnapshot | undefined =
    boundRunId && activeStream.view?.id === boundRunId ? activeStream.view : undefined;
  const snapshotLiveView: RunSnapshot | undefined =
    snapshot && snapshotStream.view?.id === snapshot.runId ? snapshotStream.view : undefined;

  const startingActive = !!activeId && starting === activeId;
  const phase: RunPhase = startingActive
    ? 'starting'
    : runPhase(activeStreamView?.status ?? boundSummary?.status);
  const mode: WorkbenchMode = snapshot ? 'snapshot' : modeOf(phase, !!boundRunId, false);
  const liveActive = mode === 'run' && isActivePhase(phase);

  const runViewState = activeId ? runViews[activeId] : undefined;
  const runView: RunViewState =
    runViewState && runViewState.runId === boundRunId ? runViewState : { runId: boundRunId };
  const runFrameList = useMemo(
    () => (activeStreamView ? runFrames(activeStreamView.graph) : []),
    [activeStreamView],
  );
  const runFrame = mode === 'run' && activeStreamView
    ? (runFrameList.find((frame) => frame.id === runView.frameId) ?? activeStreamView.graph)
    : undefined;
  const snapshotFrameList = useMemo(
    () => (snapshotLiveView ? runFrames(snapshotLiveView.graph) : []),
    [snapshotLiveView],
  );
  const snapshotFrame = snapshotLiveView
    ? (snapshotFrameList.find((frame) => frame.id === snapshotView.frameId) ?? snapshotLiveView.graph)
    : undefined;

  const lastView: RunSnapshot | undefined =
    (mode === 'edit' || mode === 'starting') &&
    activeStreamView &&
    activeStreamView.workflowId === activeId &&
    isTerminalRunStatus(activeStreamView.status)
      ? activeStreamView
      : undefined;
  const editOverlay: Map<string, NodeOverlay> | undefined = useMemo(() => {
    if ((mode !== 'edit' && mode !== 'starting') || !lastView || !activeState) return undefined;
    // Never overlay previous-round statuses onto a current definition (draft subgraph layer).
    if (activeState.path.length > 0) return undefined;
    return lastRunStatuses(lastView, activeState.graph);
  }, [mode, lastView, activeState]);

  const viewKey = snapshot ? 'snapshot:' + snapshot.runId : (activeId ?? '');
  const expanded = overviews[viewKey];
  const recorded = snapshot ? snapshotLiveView : activeStreamView;
  const viewingRecord = mode === 'snapshot' || mode === 'run';
  // Only the team panel is independent of the run canvas's frame and selection.
  const display: RunViewState = snapshot ? snapshotView : viewingRecord ? runView : { team: runView.team };
  const teamState = display.team;
  const teamVisible = !!teamState && teamState.open !== false && !expanded;
  const visibleCardCollapsed = teamVisible ? !teamState.cardOpen : cardCollapsed;
  const locked = mode !== 'edit' || !!expanded || teamVisible;
  const frame = snapshot ? snapshotFrame : runFrame;
  const matchesDraft = useMemo(
    () =>
      !!recorded &&
      !activeState?.dirty &&
      recorded.workflowId === activeId &&
      JSON.stringify(recorded.workflow.graph) === JSON.stringify(activeState?.draft.graph),
    [recorded?.id, activeState?.draft.graph, activeState?.dirty, activeId],
  );
  const source: OverviewSource | undefined =
    snapshot && !snapshotLiveView
      ? undefined
      : recorded && (viewingRecord || expanded?.runId === recorded.id || matchesDraft)
        ? {
            id: recorded.workflowId,
            workflow: recorded.workflow,
            run: recorded,
          }
        : activeState && activeId
          ? {
              id: activeId,
              workflow: activeState.draft,
              resolve: (id) => editorStates[id]?.draft ?? workflowsById.get(id)?.value,
            }
          : undefined;
  const root = useMemo(
    () => (source && (expanded || display.inline) ? overview(source) : undefined),
    [!!expanded, display.inline, source?.run, source?.rounds, source?.workflow, editorStates],
  );
  function toggleOverview() {
    if (!source || !nodeTypes) return;
    if (expanded) {
      setOverviews((old) => ({ ...old, [viewKey]: undefined }));
      return;
    }
    const layer = overview(source);
    const positions = { ...place(layer.graph, nodeTypes, false), ...source.workflow.layout };
    const sizes: Record<string, { width: number; height: number }> = {};
    if (!activeState?.path.length && !display.inline && (!frame || frame === recorded?.graph) && !snapshotFrame?.id) {
      document
        .querySelectorAll<HTMLElement>('.studio-tab-pane:not([hidden]) .react-flow__node')
        .forEach((el) => {
          if (el.dataset.id) sizes[el.dataset.id] = { width: el.offsetWidth, height: el.offsetHeight };
        });
    }
    const layout = expand(layer, positions, sizes);
    setOverviews((old) => ({
      ...old,
      [viewKey]: { layout, runId: source.run?.id },
    }));
  }
  function changeOverview(patch: Partial<OverviewState>) {
    setOverviews((old) => (old[viewKey] ? { ...old, [viewKey]: { ...old[viewKey], ...patch } } : old));
  }
  const overviewView: OverviewView | undefined =
    expanded && root && source
      ? {
          root,
          source,
          state: expanded,
          change: changeOverview,
          onEnterTeam: (item) => enterTeamFromOverview(item),
        }
      : undefined;
  function showFrame(frameId: string) {
    const patch = { frameId, inline: undefined, selected: undefined, edge: undefined };
    if (snapshot) setSnapshotView((old) => ({ ...old, ...patch }));
    else updateRunView(patch);
  }
  function inlinePath(path?: string[]) {
    const patch = { inline: path, selected: undefined, edge: undefined };
    if (snapshot) setSnapshotView((old) => ({ ...old, ...patch }));
    else updateRunView(patch);
  }
  const trail = expanded ? expanded.trail : display.inline;
  const items = root && trail ? flatten(root) : [];
  const ancestors = trail
    ?.slice(1)
    .map((_, i) => items.find((item) => pathKey(item) === JSON.stringify(trail.slice(0, i + 2))));
  const localOwner = ancestors?.at(-1);
  const local = localOwner?.child;
  const localFrame = localOwner?.slot?.child;
  function navigateLocal(path?: string[]) {
    if (expanded) changeOverview({ trail: path, selection: undefined, edge: undefined });
    else inlinePath(path);
  }
  /** Enter a node the same way a canvas double click does. */
  function enterViewNode(id: string) {
    if (overviewView && !local) {
      const item = overviewView.root.items.find((i) => i.node.id === id);
      if (item && isSupervisorNode(item.node)) enterTeamFromOverview(item);
      else if (item?.child) navigateLocal(item.path);
    } else if (local && trail && source) {
      const item = local.items.find((i) => i.node.id === id);
      if (item && isSupervisorNode(item.node)) enterTeamFromOverview(item);
      else if (item?.child) navigateLocal([...trail, id]);
    } else if (viewingRecord && recorded && frame) {
      const node = frame.graph.nodes.find((n) => n.id === id);
      if (!frame.slots.some((s) => s.node === id && s.child) && node?.config.graph)
        inlinePath([recorded.workflowId, ...(layerPath(recorded.graph, frame.id) ?? []), id]);
      else if (snapshot) handleSnapshotEnter(id);
      else handleRunEnter(id);
    } else if (locked && activeState && activeId && !snapshot) {
      if (activeState.graph.nodes.find((node) => node.id === id)?.config.graph)
        inlinePath([activeId, ...activeState.path, id]);
    }
  }
  const navigation =
    local && trail ? (
      <nav className="canvas-bar run-breadcrumb">
        <button onClick={() => navigateLocal()}>{expanded ? '返回全览' : '返回执行图'}</button>
        {ancestors?.map((item, i) => (
          <button
            key={i}
            aria-current={i === ancestors.length - 1 ? 'page' : undefined}
            onClick={() => navigateLocal(trail.slice(0, i + 2))}
          >
            {item?.node.label || item?.node.id}
          </button>
        ))}
      </nav>
    ) : !expanded && recorded && frame && viewingRecord ? (
      <CanvasBar
        root={recorded.graph}
        frameId={frame.id}
        rootTitle={recorded.workflow.name}
        nodes={nodeTypes}
        onFrame={showFrame}
      />
    ) : null;
  const projection: Partial<CanvasProps> | undefined =
    overviewView && !local
      ? {
          overview: overviewView,
          viewKey: 'overview',
          graph: overviewView.root.graph,
          selection: undefined,
          selected: overviewView.root.items.find((i) => pathKey(i) === expanded?.selection)?.node.id,
          edge:
            expanded?.edge?.path === JSON.stringify([overviewView.source.id])
              ? expanded?.edge?.index
              : undefined,
          onEdge: (index) =>
            changeOverview({
              selection: undefined,
              edge:
                index === undefined ? undefined : { path: JSON.stringify([overviewView.source.id]), index },
            }),
          onSelect: (id) =>
            changeOverview({
              selection: id ? JSON.stringify([overviewView.source.id, id]) : undefined,
              edge: undefined,
            }),
          onEnter: enterViewNode,
          statusByNode: new Map(
            overviewView.root.items.flatMap((i) => (i.slot ? [[i.node.id, { status: i.slot.status }]] : [])),
          ),
        }
      : local && trail && source
        ? {
            graph: local.graph,
            portLabels: local.portLabels,
            layout: layerLayout(source.workflow.layout, trail.slice(1)),
            viewKey: 'local' + JSON.stringify(trail),
            frame: expanded ? undefined : localFrame,
            memoryPools: expanded ? undefined : recorded?.memoryPools,
            selected: expanded
              ? local.items.find((i) => pathKey(i) === expanded.selection)?.node.id
              : display.selected,
            selection: undefined,
            edge: expanded ? expanded.edge?.index : display.edge,
            onSelect: (id) =>
              expanded
                ? changeOverview({
                    selection: id ? JSON.stringify([...trail, id]) : undefined,
                    edge: undefined,
                  })
                : selectCardNode(id),
            onEnter: enterViewNode,
            onEdge: (index) =>
              expanded
                ? changeOverview({
                    selection: undefined,
                    edge: index === undefined ? undefined : { path: JSON.stringify(trail), index },
                  })
                : snapshot
                  ? onSnapshotCanvasEdge(index)
                  : onRunCanvasEdge(index),
            statusByNode: new Map(
              local.items.flatMap((i) =>
                i.slot ? [[i.node.id, { status: i.slot.status } as NodeOverlay]] : [],
              ),
            ),
          }
        : viewingRecord && recorded && frame
          ? {
              graph: frame.graph,
              frame,
              layout: layerLayout(recorded.workflow.layout, layerPath(recorded.graph, frame.id) ?? []),
              viewKey: frame === recorded.graph ? '' : 'frame:' + frame.id,
              statusByNode: nodeStatuses(frame, recorded.interactions),
              memoryPools: recorded.memoryPools,
              selection: undefined,
              selected: display.selected,
              edge: display.edge,
              onSelect: snapshot ? onSnapshotCanvasSelect : onRunCanvasSelect,
              onEdge: snapshot ? onSnapshotCanvasEdge : onRunCanvasEdge,
              onEnter: enterViewNode,
            }
          : locked && activeState && activeId && !snapshot
            ? {
                onEnter: enterViewNode,
              }
            : lastView?.status === 'failed' ? {} : undefined;
  const cardSelected = viewingRecord ? display.selected : activeState?.selected;
  const cardEdge = viewingRecord ? display.edge : undefined;
  const cardView = viewingRecord ? recorded : undefined;

  if (projection && recorded && (viewingRecord || lastView)) {
    projection.retryAction = id => {
      const item = local?.items.find(i => i.node.id === id) ??
        (overviewView && flatten(overviewView.root).find(i => pathKey(i) === id)) ??
        overviewView?.root.items.find(i => i.node.id === id);
      const current = frame ?? (lastView && activeState ? frameAtDraftPath(lastView.graph, activeState.path) : undefined);
      const slot = item ? item.slot : current?.slots.find(s => s.node === id);
      if (lastView && activeState?.dirty) return { reason: '草稿有修改，请从运行历史打开原失败记录。' };
      if (recorded.status === 'paused' && !recorded.live) return { reason: '这是只读快照，请打开当前运行。' };
      if (controlling || cancelling) return { reason: '正在处理运行操作，请稍后重试。' };
      if (!slot) return { reason: '请进入子工作流，选择对应的失败实例。' };
      if (slot.status !== 'failed') return { reason: slot.child?.status === 'failed' ||
        (slot.child && runFrames(slot.child).some(f => f.slots.some(s => s.status === 'failed')))
        ? '请进入子工作流，选择失败的节点。' : '仅失败节点可重试，已完成的步骤会保留。' };
      if (!['paused', 'failed'].includes(recorded.status)) return { reason: '请等待运行暂停或失败后重试。' };
      return { execute: () => void inspectFailure(undefined, slot.id) };
    };
  }
  const snapshotSummary = snapshot ? project?.runs.find((run) => run.id === snapshot.runId) : undefined;
  const snapshotName = snapshotSummary?.title || snapshotLiveView?.workflow.name || '只读快照';
  const snapshotStatus = snapshotLiveView?.status ?? snapshotSummary?.status;
  const snapshotRecordedLive = !!snapshotSummary && isRecordedLiveSnapshot(snapshotSummary);

  // ---- question queue (active workflow's root run, all subgraphs) --------------------
  const dismissedSet = useMemo(
    () => new Set(Object.keys(dismissedQuestions).filter((key) => dismissedQuestions[key])),
    [dismissedQuestions],
  );
  const questionItems: QuestionItem[] = useMemo(
    () =>
      !snapshot && activeId && activeStreamView && activeStreamView.workflowId === activeId
        ? questionQueue(activeStreamView, activeId, { nodes: nodeTypes, dismissed: dismissedSet })
        : [],
    [snapshot, activeId, activeStreamView, nodeTypes, dismissedSet],
  );
  const activeQuestion = useMemo(
    () => questionHead(questionItems, dismissedSet).item,
    [questionItems, dismissedSet],
  );

  // ---- deep-link / focus resolution --------------------------------------------------
  const openRunTarget = useCallback(
    async (
      targetRunId: string,
      focus?: RunFocus,
      options: { fromRoute?: boolean } = {},
    ) => {
      if (narrow) setDrawer(false);
      setMenuOpen(false);
      let runs = project?.runs ?? [];
      let link = resolveRunLink(runs, targetRunId);
      if (link.kind === 'missing') {
        try {
          runs = await projects.runs(projectId);
          setProject((current) => (current ? { ...current, runs } : current));
          link = resolveRunLink(runs, targetRunId);
        } catch {
          link = { kind: 'missing' };
        }
      }
      if (link.kind === 'missing') {
        handledRun.current = undefined;
        setSnapshot(undefined);
        setSnapshotView({});
        report('找不到该运行记录，可能已被移除。');
        onNavigate(projectPageHash(projectId, 'runs'));
        return;
      }
      const found = link.run;
      const token = projectId + ':' + found.id;
      handledRun.current = token;
      const withFocus = focus ? { ...focus, at: focus.at ?? ++runFocusAt.current } : undefined;
      if (link.kind === 'active') {
        setSnapshot(undefined);
        setSnapshotView({});
        const workflow = found.workflowId;
        setBindings((previous) =>
          previous[workflow] === found!.id ? previous : { ...previous, [workflow]: found!.id },
        );
        setOpenTabs((previous) => (previous.includes(workflow) ? previous : [...previous, workflow]));
        setRunViews((previous) => {
          const current = previous[workflow];
          return current?.runId === found!.id ? previous : { ...previous, [workflow]: { runId: found!.id } };
        });
        lastActive.current = workflow;
        if (withFocus)
          setPendingFocus({ runId: found.id, workflowId: workflow, focus: withFocus, mode: 'run' });
        if (options.fromRoute || runId) onNavigate(projectHash(projectId, workflow));
        else onNavigate(projectHash(projectId, workflow));
        return;
      }
      setSnapshot({ runId: found.id });
      setSnapshotView({});
      if (withFocus)
        setPendingFocus({ runId: found.id, workflowId: found.workflowId, focus: withFocus, mode: 'snapshot' });
      if (!options.fromRoute) onNavigate(projectRunHash(projectId, found.id));
    },
    [project, projectId, onNavigate, narrow, runId],
  );

  // Deep links: `/run/:runId` resolves to the active workflow tab, a read-only snapshot, or
  // the history list with a notice. The same resolver is used by history and desktop commands.
  useEffect(() => {
    if (!project) return;
    if (!runId) {
      handledRun.current = undefined;
      // 从 `/run/:id` 只读快照切回工作流或其它页面时，URL 已不指向该运行；同步退出快照上下文。
      if (snapshot) {
        setSnapshot(undefined);
        setSnapshotView({});
        setPendingFocus(undefined);
      }
      return;
    }
    const token = projectId + ':' + runId;
    if (handledRun.current === token) return;
    handledRun.current = token;
    void openRunTarget(runId, undefined, { fromRoute: true });
  }, [project, runId, projectId, openRunTarget, snapshot]);

  useEffect(() => {
    if (!focusRequest || !project) return;
    if (appliedFocusAt.current === focusRequest.at) return;
    appliedFocusAt.current = focusRequest.at;
    const focus = { ...focusRequest.focus, at: focusRequest.focus.at ?? ++runFocusAt.current };
    void openRunTarget(focusRequest.runId, focus);
  }, [focusRequest, project, openRunTarget]);

  // Apply a queued focus request once the relevant snapshot is loaded. The same path serves
  // deep links, pending jumps and desktop focus-run/open-pending.
  useEffect(() => {
    const request = pendingFocus;
    if (!request) return;
    const isSnapshot = request.mode === 'snapshot';
    if (isSnapshot) {
      if (!snapshot || snapshot.runId !== request.runId || !snapshotLiveView) return;
    } else {
      if (activeId !== request.workflowId) return;
      if (!activeStreamView || activeStreamView.id !== request.runId) return;
    }
    const view = isSnapshot ? snapshotLiveView! : activeStreamView!;
    const target = resolveRunFocus(view.graph, request.focus, view.interactions);
    setPendingFocus(undefined);
    if (isSnapshot) {
      const next: Partial<RunViewState> = {};
      if (target.frameId !== undefined) next.frameId = target.frameId;
      next.selected = target.node;
      next.edge = undefined;
      setSnapshotView((previous) => ({ ...previous, ...next }));
      if (target.tab === 'run') {
        setCardCollapsed(false);
        updateCardTab('run');
      }
      if (target.missing)
        report(target.missing === 'interaction' ? '待处理事项已处理或不存在。' : '找不到要定位的节点。');
      return;
    }
    const next: Partial<RunViewState> = { runId: view.id };
    if (target.frameId !== undefined) next.frameId = target.frameId;
    next.selected = target.node;
    next.edge = undefined;
    if (!target.interactionId) updateRunView({...next,inline:undefined});
    if (!target.interactionId && target.tab === 'run') {
      setCardCollapsed(false);
      updateCardTab('run');
    }
    if (target.interactionId) {
      const item = view.interactions.find((row) => row.id === target.interactionId);
      if (item && item.status === 'Pending') {
        if (item.kind === 'business' && item.questions.length > 0 && request.workflowId) {
          setDismissedQuestions((previous) => {
            const nextDismissed = { ...previous };
            delete nextDismissed[dismissKey(request.workflowId!, item.id)];
            return nextDismissed;
          });
          setPendingTarget(undefined);
        } else {
          setPendingTarget({ runId: request.runId, interactionId: item.id });
        }
      } else {
        report('待处理事项已处理或不存在。');
      }
    }
    if (target.missing)
      report(target.missing === 'interaction' ? '待处理事项已处理或不存在。' : '找不到要定位的节点。');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingFocus, snapshot?.runId, snapshotLiveView, activeStreamView, activeId]);

  // A pending control whose interaction disappeared (answered/consumed/cancelled) closes.
  useEffect(() => {
    if (!pendingTarget) return;
    if (!activeStreamView || activeStreamView.id !== pendingTarget.runId) return;
    const item = activeStreamView.interactions.find((row) => row.id === pendingTarget.interactionId);
    if (!item || item.status !== 'Pending') setPendingTarget(undefined);
  }, [pendingTarget, activeStreamView]);

  // Only a locally started run may take focus, once its discussion frame exists.
  const followDiscussion = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!followDiscussion.current) return;
    if (pendingFocus || !workspaceView || snapshot || boundRunId !== followDiscussion.current) {
      followDiscussion.current = undefined;
      return;
    }
    if (!activeStreamView || mode !== 'run') return;
    const target = activeDiscussion(activeStreamView.graph);
    if (!target) return;
    updateRunView({ ...target, inline: undefined, edge: undefined });
    if (cardCollapsedRef.current) updateCardCollapsed(false);
    if (cardTabRef.current !== 'run') updateCardTab('run');
  }, [activeStreamView, boundRunId, mode, pendingFocus, snapshot, workspaceView]);

  // Keep the live canvas stable through both clicks of a module double-click.
  // Only historical snapshots expand the inspector on selection.
  const selectionToken = JSON.stringify([activeId, mode, display.frameId, cardSelected,cardEdge]);
  useEffect(() => {
    if (!cardSelected && cardEdge===undefined) {
      lastSelected.current = '';
      return;
    }
    if (teamVisible || lastSelected.current === selectionToken) return;
    lastSelected.current = selectionToken;
    if (!viewingRecord) {
      if (cardTabRef.current !== 'run' && !cardCollapsedRef.current) updateCardTab('properties');
      return;
    }
    if (mode === 'snapshot' && cardCollapsedRef.current) updateCardCollapsed(false);
    if (cardTabRef.current !== 'run') updateCardTab('run');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionToken, cardSelected, cardEdge, viewingRecord, mode]);

  // Git is hidden in snapshots; leave the hidden tab for a readable one.
  useEffect(() => {
    if (snapshot && cardTab === 'git') updateCardTab('run');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, cardTab]);

  // Refresh Git after a run reaches a terminal status (the list may have changed during the run).
  useEffect(() => {
    const status = activeStreamView?.status;
    if (status && isTerminalRunStatus(status) && previousSnapshotStatus.current && previousSnapshotStatus.current !== status)
      setGitRefreshKey((value) => value + 1);
    previousSnapshotStatus.current = status;
  }, [activeStreamView?.status]);

  // Clear the local "cancelling" marker when the server confirms a terminal status.
  useEffect(() => {
    if (!cancelling) return;
    if (cancelling !== boundRunId) {
      setCancelling(undefined);
      return;
    }
    if (activeStreamView && isTerminalRunStatus(activeStreamView.status)) {
      setCancelling(undefined);
    }
  }, [cancelling, boundRunId, activeStreamView]);

  useEffect(() => {
    if (!onRegisterCommands) return;
    return onRegisterCommands((command) => commandHandlerRef.current?.(command) ?? false);
  }, [onRegisterCommands]);

  useEffect(() => {
    if (!onShellState) return;
    onShellState({
      projectName: project?.name,
      hasProject: !!project,
      activeWorkflow: !!activeWorkflow,
      canSave: !!activeWorkflow && !!activeState && !locked && !activeState.busy && !closing,
      canCloseProject: !!project && !closing && !closeState,
      hasTabs: openTabs.length > 0,
      workflowView: view === 'workflow',
      canUndo: !locked && !!activeState?.canUndo,
      canRedo: !locked && !!activeState?.canRedo,
      canCopy: !locked && !!activeState && activeState.selection.length > 0,
      canCut: !locked && !!activeState && activeState.selection.length > 0,
      canPaste: !locked && !!activeState?.clipboardReady,
      canSelectAll: !locked && !!activeState && activeState.graph.nodes.length > 0,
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
    locked,
  ]);

  // ---- helpers ------------------------------------------------------------------------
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
  function commitSidebarDrag(collapsed: boolean) {
    writePref('sidebar', collapsed ? 'icons' : 'full');
    if (collapsed) sidebarToggle.current?.focus({ preventScroll: true });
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

  function updateRunView(patch: Partial<RunViewState>) {
    followDiscussion.current = undefined;
    if (!activeId) return;
    const workflowIdKey = activeId;
    const runIdKey = boundRunId;
    setRunViews((previous) => {
      const current =
        previous[workflowIdKey] && previous[workflowIdKey]!.runId === runIdKey
          ? previous[workflowIdKey]!
          : { runId: runIdKey };
      return { ...previous, [workflowIdKey]: { ...current, ...patch, runId: runIdKey } };
    });
  }

  /** Update only the independent team subgraph state; parent selection/edge never change. */
  function patchTeamView(
    mutator: (team: TeamViewState | undefined) => TeamViewState | undefined,
  ) {
    if (snapshot) {
      setSnapshotView((previous) => {
        const nextTeam = mutator(previous.team);
        const { team: _previousTeam, ...rest } = previous;
        return nextTeam ? { ...rest, team: nextTeam } : rest;
      });
      return;
    }
    if (!activeId) return;
    const workflowIdKey = activeId;
    const runIdKey = boundRunId;
    setRunViews((previous) => {
      const current =
        previous[workflowIdKey] && previous[workflowIdKey]!.runId === runIdKey
          ? previous[workflowIdKey]!
          : { runId: runIdKey };
      const nextTeam = mutator(current.team);
      const { team: _previousTeam, ...rest } = current;
      return {
        ...previous,
        [workflowIdKey]: nextTeam
          ? { ...rest, team: nextTeam, runId: runIdKey }
          : { ...rest, runId: runIdKey },
      };
    });
  }

  function updateTeamView(patch: Partial<TeamViewState>) {
    patchTeamView((team) => (team ? { ...team, ...patch } : undefined));
  }

  /**
   * Enter the main-canvas team graph for a supervisor node. Re-entering the same board reopens
   * the retained selection and version, with the run card closed on every entry.
   */
  function openTeam(owner: string, frameId?: string, draftPath?: string[]) {
    patchTeamView((existing) => {
      if (existing && existing.owner === owner && (existing.frameId ?? undefined) === frameId) {
        return {
          ...existing,
          open: true,
          cardOpen: false,
          tab: 'run',
          ...(draftPath !== undefined ? { draftPath } : {}),
        };
      }
      return {
        owner,
        ...(frameId ? { frameId } : {}),
        ...(draftPath !== undefined ? { draftPath } : {}),
        open: true,
        follow: true,
        tab: 'run',
      };
    });
    if (expanded) setOverviews((previous) => ({ ...previous, [viewKey]: undefined }));
  }

  function closeTeam() {
    updateTeamView({ open: false });
  }

  function clearSnapshot() {
    setSnapshot(undefined);
    setSnapshotView({});
    setPendingTarget(undefined);
  }

  function closeSnapshot() {
    clearSnapshot();
    onNavigate(projectPageHash(projectId, 'runs'));
  }

  function openWorkflow(id: string) {
    if (!workflowsById.has(id)) return;
    setOpenTabs((previous) => (previous.includes(id) ? previous : [...previous, id]));
    clearSnapshot();
    if (narrow) setDrawer(false);
    onNavigate(projectHash(projectId, id));
  }

  function goPage(target: ProjectPageView, request?: RepairTarget) {
    setRepair(request);
    if (narrow) setDrawer(false);
    setMenuOpen(false);
    if (target === 'settings' || target === 'models') {
      settingsTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      clearSnapshot();
      setSettings(target === 'models' ? 'models' : 'project');
      return;
    }
    clearSnapshot();
    setSettings(undefined);
    onNavigate(projectPageHash(projectId, target));
  }

  function goWorkflow() {
    const target = activeId;
    if (target) openWorkflow(target);
    else {
      if (narrow) setDrawer(false);
      clearSnapshot();
      onNavigate(projectHash(projectId));
    }
  }

  function openNewWorkflow(trigger?: HTMLElement | null, templateId = '') {
    setInitialTemplate(templateId);
    if (trigger) newWorkflowTrigger.current = trigger;
    setNewWorkflowDefault(nextWorkflowName(project?.workflows.map((item) => item.value.name) ?? []));
    setNameDialog('create');
  }

  async function createWorkflow(name: string, template?: Workflow) {
    leaseGuard();
    const value: Workflow = { name, graph: template?.graph ?? blank() };
    if (template?.layout) value.layout = template.layout;
    const resource = await projects.createWorkflow(projectId, { value });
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
        notify(kind === 'copy' ? `已另存工作流“${resource.value.name}”。` : '画布已保存');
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

  function moveTab(id: string, to: number) {
    const current = openTabsRef.current;
    const from = current.indexOf(id);
    if (from === -1 || to === from || to >= current.length) return;
    const next = current.filter((tab) => tab !== id);
    next.splice(to, 0, id);
    setOpenTabs(next);
  }

  function closeTabNow(id: string, navigate = true) {
    const index = openTabs.indexOf(id);
    const remaining = openTabs.filter((tab) => tab !== id);
    setOpenTabs(remaining);
    setOverviews(old=>({...old,[id]:undefined}));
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
    if (moduleEditor.current && !moduleEditor.current.canLeave()) return;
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
    if (locked) return true;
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
    const actions = editingModule
      ? moduleEditor.current?.actions
      : workspaceView && activeId && !locked ? actionsRef.current.get(activeId) : undefined;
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
    if (snapshot) {
      closeSnapshot();
      return true;
    }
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
      if (mode !== 'edit') {
        await respondDraft(request.id, {
          ok: true,
          value: {
            saved: false,
            code: 'PROJECT_LOCKED',
            message: '当前工作流正在执行或查看只读快照，暂不能保存草稿；请等待运行结束后再关闭。',
          },
        });
        return true;
      }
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
    if (mode === 'edit') for (const id of targets) actionsRef.current.get(id)?.discard();
    setGuard(undefined);
    setCloseState(undefined);
    await respondDraft(request.id, { ok: true, value: { discarded: true } });
    return true;
  }

  commandHandlerRef.current = async (command) => {
    if (command.type === 'request') return handleDraftRequest(command.request);
    switch (command.action) {
      case 'save':
        if (editingModule) return moduleEditor.current?.actions?.save('save') ?? true;
        return saveActiveWorkflow();
      case 'close-project':
        requestProjectClose();
        return true;
      case 'close-tab':
        if (editingModule) {
          if (moduleEditor.current?.canLeave()) setModuleSelection(undefined);
          return true;
        }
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
        if (workspaceView && !expanded) updateBottomCollapsed(!bottomCollapsed);
        return true;
      default:
        return false;
    }
  };

  function renameActive() {
    if (!activeWorkflow || locked) return;
    const current = activeState?.draft.name ?? activeWorkflow.value.name;
    newWorkflowTrigger.current = menuButton.current;
    setNewWorkflowDefault(current);
    setNameDialog('rename');
  }

  async function startWorkflow() {
    if (!activeWorkflow || !activeState || activeState.busy || locked || starting)
      return;
    const workflowId = activeWorkflow.id;
    setStarting(workflowId);
    let submitted = false;
    try {
      if (activeState.dirty) {
        const saved = await actionsRef.current.get(workflowId)?.save('launch');
        if (!saved || activeEditor.current !== workflowId) return;
      }
      const choices = nodeTypes ? manualSkills(activeState.draft.graph, nodeTypes) : [];
      if (choices.length) return setSkillPrompt({ workflowId, choices });
      submitted = true;
      await startTextRun(workflowId);
    } finally {
      if (!submitted) setStarting(undefined);
    }
  }

  async function startTextRun(workflowId: string, skillSelections?: SkillSelection[]) {
    setStarting(workflowId);
    try {
      const started = await projects.startRun(projectId, { workflowId, skillSelections });
      handleStarted(workflowId, started.runId);
    } catch (error) {
      const runs = await projects.runs(projectId).catch(() => []);
      const active = runs.find(
        (run) =>
          run.workflowId === workflowId &&
          run.live !== false &&
          ['running', 'waiting', 'pausing', 'paused', 'cancelling'].includes(run.status),
      );
      if (active) handleStarted(workflowId, active.id);
      else {
        setStarting(undefined);
        const message = simpleError(error, '启动失败，请核对运行历史。');
        setSkillPrompt((old) => (old ? { ...old, error: message } : undefined));
        if (!skillPrompt) report(message);
      }
    }
  }

  function handleStarted(workflowIdKey: string, startedRunId: string) {
    // Ignore requests issued before this launch even after the new summary has arrived.
    launchVersion.current++;
    setSkillPrompt(undefined);
    setStarting(undefined);
    setBindings((previous) => ({ ...previous, [workflowIdKey]: startedRunId }));
    setAwaitingSummary((previous) => ({ ...previous, [workflowIdKey]: startedRunId }));
    setOpenTabs((previous) => (previous.includes(workflowIdKey) ? previous : [...previous, workflowIdKey]));
    followDiscussion.current = startedRunId;
    setRunViews((previous) => ({
      ...previous,
      [workflowIdKey]: { runId: startedRunId },
    }));
    clearSnapshot();
    lastActive.current = workflowIdKey;
    handledRun.current = projectId + ':' + startedRunId;
    if (runId) onNavigate(projectHash(projectId, workflowIdKey));
    void reloadProject().catch(() => undefined);
    void refreshRuns();
  }

  async function inspectFailure(failureId?: string, slotId?: string) {
    const run = recorded;
    if (!run || (!snapshot && run.workflowId !== activeId) || controlling || cancelling) return;
    setControlling(run.id);
    try {
      if (!failureId) {
        const preview = await projects.runRecovery(run.id);
        if (slotId) preview.failures = preview.failures.filter(f => f.slotId === slotId);
        setRecovery(preview);
      }
      else if (recovery?.runId === run.id) {
        const result = await projects.retry(run.id, failureId, recovery.version);
        if (snapshot || result.runId !== run.id) handleStarted(run.workflowId, result.runId);
        setRecovery(undefined);
      }
    } catch (error) {
      report(errorCode(error) === 'VERSION_CONFLICT'
        ? '运行状态已变化，请重新核对后再确认。'
        : errorCode(error) === 'RUN_NOT_FOUND' ? '本机没有原运行数据，仅有工程镜像无法续跑。'
        : simpleError(error, '暂时无法重试，请检查运行状态。'));
      if (failureId) {
        try { setRecovery(await projects.runRecovery(run.id)); }
        catch { setRecovery(undefined); }
      }
    } finally {
      setControlling(undefined);
      activeStream.refresh();
      void refreshRuns();
    }
  }

  async function controlActiveRun(action: 'pause' | 'resume') {
    const run = activeStreamView;
    if (snapshot || !run?.live || run.workflowId !== activeId || controlling || cancelling ||
        !run.actions.includes(action)) return;
    setControlling(run.id);
    try {
      await projects.controlRun(run.id, action, run.version);
    } catch (error) {
      report(errorCode(error) === 'VERSION_CONFLICT'
        ? '运行状态已变化，刷新后请重新确认。'
        : simpleError(error, '请检查运行状态和问题面板后重试。'));
    } finally {
      setControlling(undefined);
      activeStream.refresh();
      void refreshRuns();
    }
  }

  async function cancelActiveRun() {
    const run = activeStreamView ?? boundSummary;
    if (snapshot || !activeId || !boundRunId || cancelling || !run || run.workflowId !== activeId ||
        !canControlRun(phase, { live: run.live })) return;
    setCancelling(boundRunId);
    try {
      try {
        await projects.cancelRun(boundRunId, run.version);
      } catch (error) {
        // 草稿保存也会推进运行版本。仅在明确拒绝旧版本后核对原运行，最多重试一次。
        if (errorCode(error) !== 'VERSION_CONFLICT') throw error;
        const latest = await projects.run(projectId, boundRunId);
        if (latest.id !== boundRunId || latest.workflowId !== activeId || !latest.live) throw error;
        if (canControlRun(runPhase(latest.status))) {
          await projects.cancelRun(boundRunId, latest.version);
        }
      }
    } catch (error) {
      setCancelling(undefined);
      report(simpleError(error, '未能终止任务，请核对运行状态后重试。'));
    } finally {
      activeStream.refresh();
      void refreshRuns();
    }
  }

  const refreshActiveRun = useCallback(() => {
    if (snapshot) {
      snapshotStream.refresh();
      return;
    }
    activeStream.refresh();
    void refreshRuns();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, snapshotStream.refresh, activeStream.refresh, refreshRuns]);

  function selectCardNode(node?: string) {
    if (!viewingRecord) {
      if (activeId) actionsRef.current.get(activeId)?.select(node);
      return;
    }
    if (mode === 'snapshot') {
      setSnapshotView((previous) => ({ ...previous, selected: node, edge: undefined }));
      return;
    }
    updateRunView({ selected: node, edge: undefined });
  }

  function onRunCanvasSelect(node?: string) {
    updateRunView({ selected: node, edge: undefined });
  }
  function onRunCanvasEdge(index?: number) {
    updateRunView({ edge: index, ...(index !== undefined ? { selected: undefined } : {}) });
  }
  function onSnapshotCanvasSelect(node?: string) {
    setSnapshotView((previous) => ({ ...previous, selected: node, edge: undefined }));
  }
  function onSnapshotCanvasEdge(index?: number) {
    setSnapshotView((previous) => ({
      ...previous,
      edge: index,
      ...(index !== undefined ? { selected: undefined } : {}),
    }));
  }

  /** Resolve the orchestrator context for a node and open its team view. */
  function enterTeamForNode(nodeId: string): boolean {
    // Edit mode draft canvas: use the last run's frame that matches the draft module path.
    if (mode === 'edit' && !viewingRecord && activeId) {
      const state = editorStatesRef.current[activeId];
      const draftNode = state?.graph.nodes.find((node) => node.id === nodeId);
      if (isSupervisorNode(draftNode)) {
        const path = state?.path ?? [];
        const parent = lastView ? frameAtDraftPath(lastView.graph, path) : undefined;
        openTeam(nodeId, parent?.id, path);
        return true;
      }
    }
    const currentFrame = snapshot ? snapshotFrame : frame;
    const directNode = currentFrame?.graph.nodes.find((node) => node.id === nodeId);
    if (isSupervisorNode(directNode)) {
      openTeam(nodeId, currentFrame?.id, undefined);
      return true;
    }
    // The run page can show a last-run frame outside the current draft layer.
    const currentView = snapshot ? snapshotLiveView : (activeStreamView ?? lastView);
    if (currentView) {
      const hit = findSlotByNode(currentView.graph, nodeId);
      const node = hit?.frame.graph.nodes.find((item) => item.id === nodeId);
      if (hit && isSupervisorNode(node)) {
        const draftPath = mode === 'edit' && !viewingRecord ? activeState?.path : undefined;
        openTeam(nodeId, hit.frame.id, draftPath);
        return true;
      }
    }
    return false;
  }

  function enterTeamFromOverview(item: OverviewItem) {
    const draftPath = item.path.slice(1, -1);
    if (mode === 'edit' && !viewingRecord) {
      const parent = lastView ? frameAtDraftPath(lastView.graph, draftPath) : undefined;
      openTeam(item.node.id, parent?.id ?? item.frameId, draftPath);
      return;
    }
    openTeam(item.node.id, item.frameId, undefined);
  }

  function exitTeamCrumb(crumb: TeamCrumb) {
    if (crumb.current || !teamState) return;
    if (mode === 'edit' && !viewingRecord) {
      const target = crumb.path ?? teamState.draftPath ?? activeState?.path ?? [];
      const currentPath = activeState?.path ?? [];
      if (JSON.stringify(target) !== JSON.stringify(currentPath))
        actionsRef.current.get(activeId ?? '')?.navigate(target);
      closeTeam();
      return;
    }
    const targetFrameId = crumb.frameId;
    if (targetFrameId) {
      const sameFrame = (snapshot ? snapshotView.frameId : runView.frameId) === targetFrameId;
      if (snapshot) {
        setSnapshotView((previous) => ({
          ...previous,
          frameId: targetFrameId,
          ...(sameFrame ? {} : { selected: undefined, edge: undefined }),
          team: previous.team ? { ...previous.team, open: false } : undefined,
        }));
      } else {
        updateRunView({
          frameId: targetFrameId,
          ...(sameFrame ? {} : { selected: undefined, edge: undefined }),
          team: { ...teamState, open: false },
        });
      }
      return;
    }
    closeTeam();
  }

  function handleRunEnter(nodeId: string) {
    if (enterTeamForNode(nodeId)) return;
    if (!runFrame || !activeStreamView) return;
    const slot = runFrame.slots.find((item) => item.node === nodeId);
    if (slot?.child) {
      updateRunView({ frameId: slot.child.id, selected: undefined, edge: undefined });
      return;
    }
    report(runEnterMessage(slot));
  }

  function handleSnapshotEnter(nodeId: string) {
    if (enterTeamForNode(nodeId)) return;
    if (!snapshotFrame || !snapshotLiveView) return;
    const slot = snapshotFrame.slots.find((item) => item.node === nodeId);
    if (slot?.child) {
      const childFrameId = slot.child.id;
      setSnapshotView((previous) => ({
        ...previous,
        frameId: childFrameId,
        selected: undefined,
        edge: undefined,
      }));
      return;
    }
    report('快照中没有该节点的执行子图。');
  }

  function handleEditorEnter(
    workflowIdKey: string,
    nodeId: string,
    kind: 'subgraph' | 'module' | 'call' | 'supervisor',
    enterDraft: () => void,
  ) {
    const state = editorStatesRef.current[workflowIdKey];
    const node = state?.graph.nodes.find((item) => item.id === nodeId);
    if (kind === 'supervisor') {
      const path = state?.path ?? [];
      const parent = lastView ? frameAtDraftPath(lastView.graph, path) : undefined;
      openTeam(nodeId, parent?.id, path);
      return;
    }
    if (kind === 'subgraph') {
      enterDraft();
      return;
    }
    const projectModule =
      node?.type === 'module' ? resolveProjectModuleTarget(node.config, projectModules) : undefined;
    if (projectModule?.known) {
      notify('已打开模块库查看当前定义。');
      goPage('modules');
      return;
    }
    report('该节点没有可编辑的当前定义。');
  }

  function openPendingItem(item: {
    runId: string;
    workflowId: string;
    interactionId: string;
    kind: string;
    node?: string;
    slotId?: string;
  }) {
    if (item.kind === 'business') {
      setDismissedQuestions((previous) => {
        const nextDismissed = { ...previous };
        delete nextDismissed[dismissKey(item.workflowId, item.interactionId)];
        return nextDismissed;
      });
    }
    void openRunTarget(item.runId, {
      ...(item.node ? { node: item.node } : {}),
      ...(item.slotId ? { slotId: item.slotId } : {}),
      interactionId: item.interactionId,
      tab: 'run',
    });
  }

  function focusRun(runIdKey: string, focus?: RunFocus) {
    if (snapshot && snapshotLiveView && runIdKey === snapshot.runId) {
      // Reading a snapshot: locate the node/frame inside the snapshot view; never switch to
      // the current definition or open live controls.
      const target = resolveRunFocus(snapshotLiveView.graph, focus, snapshotLiveView.interactions);
      setSnapshotView((previous) => ({
        ...previous,
        ...(target.frameId !== undefined ? { frameId: target.frameId } : {}),
        selected: target.node,
        edge: undefined,
      }));
      if (target.tab === 'run') {
        setCardCollapsed(false);
        updateCardTab('run');
      }
      if (target.missing)
        report(target.missing === 'interaction' ? '待处理事项已处理或不存在。' : '找不到要定位的节点。');
      return;
    }
    if (!snapshot && mode === 'edit' && runIdKey === boundRunId && lastView) {
      const target = resolveRunFocus(lastView.graph, focus, lastView.interactions);
      if (target.node && activeId) actionsRef.current.get(activeId)?.select(target.node);
      if (target.tab === 'run' || target.node || target.interactionId) {
        setCardCollapsed(false);
        updateCardTab('run');
      }
      if (target.interactionId) {
        const item = lastView.interactions.find((row) => row.id === target.interactionId);
        if (item && item.status === 'Pending' && item.kind === 'business') {
          setDismissedQuestions((previous) => {
            const nextDismissed = { ...previous };
            delete nextDismissed[dismissKey(lastView.workflowId, target.interactionId!)];
            return nextDismissed;
          });
        }
      }
      return;
    }
    void openRunTarget(runIdKey, focus);
  }

  function dismissQuestion(item: QuestionItem) {
    setDismissedQuestions((previous) => ({
      ...previous,
      [dismissKey(item.workflowId, item.interaction.id)]: true,
    }));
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
  const terminating = phase === 'cancelling' || cancelling === boundRunId;
  const pendingInteraction =
    pendingTarget && !snapshot && activeStreamView?.id === pendingTarget.runId
      ? activeStreamView.interactions.find((item) => item.id === pendingTarget.interactionId)
      : undefined;
  const shellQueueCount = activeStreamView
    ? activeStreamView.interactions.filter(
        (item) => item.status === 'Pending' && item.kind === 'shell_approval',
      ).length
    : 0;

  // ---- team subgraph (independent of parent selected/edge) -----------------------------
  let teamWorkspace: ReactNode = null;
  let teamCard: TeamCardProps | undefined;
  if (teamState) {
    const owner = teamState.owner;
    const teamView = snapshot ? snapshotLiveView : activeStreamView;
    const teamFrames = snapshot ? snapshotFrameList : runFrameList;
    let teamFrameId = teamState.frameId;
    let parentFrame = teamFrameId
      ? teamFrames.find((item) => item.id === teamFrameId)
      : undefined;
    const draftPath = teamState.draftPath ?? (mode === 'edit' && !viewingRecord ? activeState?.path : undefined);
    if (!parentFrame && teamView && mode === 'edit' && !viewingRecord) {
      const candidate = frameAtDraftPath(teamView.graph, draftPath ?? activeState?.path ?? []);
      if (candidate && (teamState.frameId === undefined || teamState.frameId === candidate.id)) {
        parentFrame = candidate;
        teamFrameId = candidate.id;
      }
    }
    const board = findTeamBoard(teamView, teamFrameId, owner);
    const selection = resolveTeamSelection(board, teamState);
    const plan = selection.plan;
    const team = selection.team;
    const preview = selection.preview;
    let draftGraph: ReturnType<typeof subgraph> | undefined;
    if (mode === 'edit' && activeState && draftPath) {
      try {
        draftGraph = subgraph(activeState.draft, draftPath);
      } catch {
        draftGraph = undefined;
      }
    }
    const draftOwner = draftGraph?.nodes.find((node) => node.id === owner);
    const recordedOwner = parentFrame?.graph.nodes.find((node) => node.id === owner);
    let fallbackOwner: GraphNode | undefined;
    if (!recordedOwner && teamView) {
      const hit = findSlotByNode(teamView.graph, owner);
      fallbackOwner = hit?.frame.graph.nodes.find((node) => node.id === owner);
    }
    const ownerNode =
      recordedOwner ??
      (mode === 'edit' && !viewingRecord ? draftOwner : undefined) ??
      fallbackOwner ??
      draftOwner;
    const model = buildTeamGraphModel({
      board,
      plan,
      team,
      ownerNode,
      frame: parentFrame,
      runStatus: teamView?.status,
      preview,
    });
    const selectedNode = selectedTeamNode(model, teamState.member);
    const selectedEdge = selectedTeamEdge(model, teamState.edgeKey);
    const teamSource: TeamSource = snapshot
      ? 'snapshot'
      : mode === 'edit' || mode === 'starting'
        ? teamView
          ? 'last'
          : 'none'
        : liveActive
          ? 'live'
          : teamView
            ? 'last'
            : 'none';
    const teamLive = !snapshot && mode === 'run' && liveActive;
    const teamOnline = snapshot ? false : liveActive && activeStream.online;
    const annotation =
      mode === 'edit' && teamView
        ? activeState?.dirty
          ? '来自上次运行 · 草稿已修改'
          : '来自上次运行'
        : undefined;
    const ownerLabel = supervisorTitle((draftOwner ?? ownerNode)?.label);
    const crumbs: TeamCrumb[] = [];
    if (mode === 'edit' && !viewingRecord) {
      const draft = activeState?.draft ?? activeWorkflow?.value;
      const path = draftPath ?? activeState?.path ?? [];
      crumbs.push({ key: 'root', label: draft?.name || '工作流', path: [] });
      let graph = draft?.graph;
      for (let index = 0; index < path.length; index += 1) {
        const node = graph?.nodes.find((item) => item.id === path[index]);
        const label =
          (typeof node?.label === 'string' && node.label.trim()) || path[index];
        const nextPath = path.slice(0, index + 1);
        crumbs.push({ key: 'module:' + nextPath.join('/'), label, path: nextPath });
        graph = node?.config?.graph as Workflow['graph'] | undefined;
      }
      crumbs.push({ key: 'team', label: ownerLabel, current: true });
    } else {
      const rootTitle = snapshot ? snapshotName : teamView?.workflow.name || '工作流';
      const trail =
        teamView && teamFrameId
          ? frameTrail(teamView.graph, teamFrameId, rootTitle, nodeTypes)
          : undefined;
      if (trail?.length) {
        for (const step of trail)
          crumbs.push({
            key: step.frameId === teamView?.graph.id ? 'root' : 'frame:' + step.frameId,
            label: step.title,
            frameId: step.frameId,
          });
      } else {
        crumbs.push({
          key: 'root',
          label: rootTitle,
          ...(teamView?.graph.id ? { frameId: teamView.graph.id } : {}),
        });
      }
      crumbs.push({ key: 'team', label: ownerLabel, current: true });
    }
    const sideContext: TeamSideContext = {
      projectId,
      runId: teamView?.id,
      view: teamView,
      parentFrame,
      frameId: teamFrameId,
      board,
      plan,
      team,
      model,
      owner,
      preview,
      source: teamSource,
      live: teamLive,
      online: teamOnline,
      runStatus: teamView?.status,
      refreshKey: teamView?.version ?? 0,
      fragments: teamLive ? activeStream.fragments : undefined,
      onTaskLocate: (taskId) =>
        updateTeamView({
          tab: 'tasks',
          taskFocus: {
            id: taskId,
            at: Math.max(Date.now(), (teamState.taskFocus?.at ?? 0) + 1),
          },
        }),
      onOwnerSelect: (nodeId) =>
        updateTeamView({ tab: 'run', member: nodeId, edgeKey: undefined }),
    };
    teamCard = teamVisible
      ? {
          context: sideContext,
          state: teamState,
          annotation,
          onChange: updateTeamView,
          ...(selectedNode ? { selected: selectedNode } : {}),
          ...(selectedEdge ? { edge: selectedEdge.edge } : {}),
        }
      : undefined;
    teamWorkspace = (
      <TeamWorkspace
        active={teamVisible}
        runId={teamView?.id}
        frameId={teamFrameId}
        owner={owner}
        board={board}
        plan={plan}
        team={team}
        model={model}
        state={teamState}
        crumbs={crumbs}
        nodeTypes={nodeTypes ?? { nodes: [], operators: [], tools: [] }}
        memory={teamMemoryRef.current}
        onExit={exitTeamCrumb}
        onChange={updateTeamView}
      />
    );
  }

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
          {!narrow && (
            <button
              ref={sidebarToggle}
              type="button"
              className="studio-collapse"
              aria-label={iconsOnly ? '展开侧栏' : '收起侧栏'}
              aria-expanded={!iconsOnly}
              aria-controls="studio-navigation"
              title={iconsOnly ? '展开侧栏' : '收起侧栏'}
              onClick={toggleSidebar}
            >
              <Icon name="layout-sidebar" size={15} />
            </button>
          )}
        </div>
        <nav className="studio-nav" id="studio-navigation">
          <button
            type="button"
            className="studio-nav-item"
            aria-label="工作流分组"
            aria-expanded={showWorkflows}
            aria-controls={!iconsOnly && project ? 'studio-workflows' : undefined}
            aria-current={!showWorkflows && view === 'workflow' ? 'page' : undefined}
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
                  <Icon name="chevron-down" size={11} />
                </span>
              </>
            )}
          </button>
          {!iconsOnly && project && (
            <div
              className="studio-workflow-group"
              id="studio-workflows"
              data-collapsed={!showWorkflows}
              inert={!showWorkflows}
            >
              <div className="studio-workflow-list">
                <button
                  type="button"
                  className="studio-workflow-link is-new"
                  onClick={(event) => openNewWorkflow(event.currentTarget)}
                >
                  <Icon name="plus-lg" size={12} />
                  <span className="studio-workflow-name">新建工作流</span>
                </button>
                {sidebarWorkflows.map((workflow, index) => {
                  const active = workflow.id === activeId && view === 'workflow';
                  const name = workflowDisplayName(workflow);
                  const badge = workflowRunBadge(
                    project.runs,
                    workflow.id,
                    bindings[workflow.id] ? { runId: bindings[workflow.id] } : undefined,
                  );
                  return (
                    <div className="studio-workflow-row" key={workflow.id}>
                      {sidebarWorkflows.length > 1 && (
                        <button
                          type="button"
                          className="studio-icon-btn studio-workflow-grip"
                          aria-label={`排序工作流：${name}`}
                          title="拖动排序，或使用上下方向键"
                          onPointerDown={(event) =>
                            startSortDrag(event, (to) => moveSidebarWorkflow(workflow.id, to), true)
                          }
                          onKeyDown={(event) => {
                            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                            event.preventDefault();
                            moveSidebarWorkflow(workflow.id, index + (event.key === 'ArrowUp' ? -1 : 1));
                          }}
                        >
                          <Icon name="grip-vertical" size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        className={'studio-workflow-link' + (active ? ' is-active' : '')}
                        aria-current={active ? 'page' : undefined}
                        title={name + (badge.pending ? ' · ' + workflowRunBadgeText(badge) : '')}
                        onClick={() => openWorkflow(workflow.id)}
                      >
                        <span className="studio-workflow-name">{name}</span>
                        {badge.pending > 0 && (
                          <span className="studio-tab-pending" aria-label={workflowRunBadgeText(badge)}>
                            {badge.pending}
                          </span>
                        )}
                        {badge.active && (
                          <span
                            className={'studio-workflow-status is-' + (badge.status ?? 'running')}
                            title={workflowRunBadgeText(badge)}
                          >
                            <Icon name={activeRunStatusIcon(badge.status)} size={11} />
                          </span>
                        )}
                        {dirtyFor(workflow.id) && (
                          <span className="studio-dirty-dot" aria-label="有未保存的更改" />
                        )}
                      </button>
                      <button
                        type="button"
                        className="studio-icon-btn studio-workflow-delete"
                        aria-label={`删除工作流：${name}`}
                        title={`删除工作流：${name}`}
                        disabled={
                          editorStates[workflow.id]?.busy ||
                          badge.active ||
                          (workflow.id === activeId && locked)
                        }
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
              </div>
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
        <ProjectMenu
          project={project}
          iconsOnly={iconsOnly}
          closing={closing}
          onSettings={(trigger) => {
            settingsTrigger.current = drawer ? navButton.current : trigger;
            setDrawer(false);
            setSettings('general');
          }}
          onCloseProject={(trigger) => {
            if (drawer) setDrawer(false);
            requestProjectClose(drawer ? navButton.current : trigger);
          }}
        />
        {!narrow && (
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
              collapsed: iconsOnly,
              onPreview: setSidebarCollapsed,
              onCommit: commitSidebarDrag,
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
                onClick={() => {
                  if (project.missing.every(item => dependencyRepair(item).page === 'models')) {
                    goPage('models', project.missing.length === 1 ? dependencyRepair(project.missing[0]).target : undefined);
                  } else {
                    if (view !== 'workflow') goWorkflow();
                    updateBottomTab('issues');
                    updateBottomCollapsed(false);
                  }
                }}
              >
                <Icon name="exclamation-triangle" size={13} /> 缺失 {project.missing.length} 项
              </button>
            </div>
          )}
        </header>
        {leaseState === 'lost' && (
          <div className="proj-alert proj-inline-alert" role="alert">
            <span>{leaseError || '工程已被其他会话占用，当前更改已保留但禁止保存。'}</span>
            <button type="button" className="proj-btn" onClick={retryLease}>
              重新取得工程锁
            </button>
          </div>
        )}
        {workspaceView && project && (
          <div className="studio-actionbar">
            <div className="studio-tabbar">
              {!locked && (
                <div className="studio-menu-wrap" ref={menuWrap}>
                  <button
                    ref={menuButton}
                    aria-label="菜单"
                    title="菜单"
                    type="button"
                    className="proj-btn"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={() => setMenuOpen((open) => !open)}
                  >
                    <Icon name="list" size={17} />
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
                        disabled={!activeWorkflow || !activeState || activeState.busy}
                        onClick={() => {
                          setMenuOpen(false);
                          setTemplateSource(activeState?.draft);
                        }}
                      >
                        <Icon name="collection" size={13} /> 保存为模板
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
              <div
                className="studio-tabs"
                role="tablist"
                aria-label={snapshot ? '运行历史' : '打开的工作流'}
                onKeyDown={snapshot ? undefined : onTabKeys}
              >
                {snapshot ? (
                  <div className="studio-tab is-active">
                    <span
                      role="tab"
                      id="studio-snapshot-tab"
                      aria-selected="true"
                      aria-controls="studio-editor-panel"
                      tabIndex={0}
                      className="studio-tab-main"
                      title={snapshotName}
                    >
                      <Icon name="lock" size={13} />
                      <span className="studio-tab-name">{snapshotName}</span>
                    </span>
                  </div>
                ) : openTabs.map((id) => {
                  const workflow = workflowsById.get(id);
                  if (!workflow) return null;
                  const active = id === activeId;
                  const name = workflowDisplayName(workflow);
                  const dirtyTab = dirtyFor(id);
                  const badge = workflowRunBadge(
                    project.runs,
                    id,
                    bindings[id] ? { runId: bindings[id] } : undefined,
                  );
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
                        onPointerDown={(event) => startSortDrag(event, (to) => moveTab(id, to))}
                        title={
                          name +
                          (dirtyTab ? ' · 有未保存的更改' : '') +
                          (badge.pending || badge.active ? ' · ' + workflowRunBadgeText(badge) : '')
                        }
                        onClick={() => {
                          if (id !== activeId) openWorkflow(id);
                        }}
                      >
                        <Icon name="diagram-3" size={13} />
                        <span className="studio-tab-name">{name}</span>
                        {badge.pending > 0 && (
                          <span className="studio-tab-pending" aria-label={workflowRunBadgeText(badge)}>
                            {badge.pending}
                          </span>
                        )}
                        {badge.active && (
                          <span
                            className={'studio-tab-status is-' + (badge.status ?? 'running')}
                            title={workflowRunBadgeText(badge)}
                            aria-label={workflowRunBadgeText(badge)}
                          >
                            <Icon name={activeRunStatusIcon(badge.status)} size={11} />
                          </span>
                        )}
                        {badge.failed && !badge.active && (
                          <span className="studio-tab-status is-failed" title={workflowRunBadgeText(badge)}>
                            <Icon name="exclamation-triangle" size={11} />
                          </span>
                        )}
                        {dirtyTab && <span className="studio-dirty-dot" aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        className="studio-tab-close"
                        aria-label={`关闭标签：${name}`}
                        title="关闭标签（不会终止运行，工作流文件保留）"
                        onClick={(event) => requestCloseTab(id, event.currentTarget)}
                      >
                        <Icon name="x-lg" size={11} />
                      </button>
                    </div>
                  );
                })}
                {!snapshot && !openTabs.length && <span className="studio-tabs-empty">没有打开的工作流标签</span>}
              </div>
            </div>
            {(source || expanded) && (
              <button
                type="button"
                className="proj-btn"
                aria-pressed={!!expanded}
                disabled={mode === 'starting' || !!skillPrompt}
                onClick={toggleOverview}
              >
                工作流全览
              </button>
            )}
            {mode === 'snapshot' && snapshot ? (
              <div className="studio-actions studio-snapshot-actions">
                <span className="proj-btn studio-snapshot-badge" role="status">
                  <Icon name="lock" size={13} /> 只读快照 ·{' '}
                  {snapshotRecordedLive ? '记录时状态 ' : ''}
                  {snapshotStatus ? snapshotStatus : '读取中'}
                </span>
                {snapshotStatus === 'failed' && <button type="button" className="proj-btn" disabled={!!controlling}
                  onClick={() => void inspectFailure()}>检查并续跑</button>}
                <button type="button" className="proj-btn" onClick={closeSnapshot}>
                  <Icon name="arrow-left" size={13} /> 返回
                </button>
              </div>
            ) : mode === 'run' ? (
              <div className="studio-actions studio-run-actions">
                <span className="proj-badge studio-run-mode">
                  <Icon name={activeRunStatusIcon(phase)} size={11} />{' '}
                  {phase === 'waiting'
                    ? '等待中'
                    : phase === 'paused'
                      ? activeStreamView?.status === 'pausing' ? '暂停中'
                        : activeStreamView?.failures?.some(f => f.status === 'pending') ? '执行失败，需要核对'
                        : activeStreamView?.manualHold ? '手动暂停'
                        : activeStreamView?.pauseCodes?.includes('MODEL_REQUEST_FAILED') ? '请求失败，可继续'
                        : '系统暂停'
                      : phase === 'cancelling'
                        ? '终止中'
                        : '执行中'}
                </span>
                {!snapshot && activeStreamView?.live && !terminating && activeStreamView.status === 'paused' &&
                  activeStreamView.failures?.some(f => f.status === 'pending') && (
                    <button type="button" className="proj-btn" disabled={!!expanded || !!controlling || !!activeStream.loadingError}
                      onClick={() => void inspectFailure()}>检查并重试</button>
                  )}
                {activeStreamView?.live && !terminating && (['pause', 'resume'] as const)
                  .filter((action) => activeStreamView.actions.includes(action))
                  .map((action) => (
                    <button
                      key={action}
                      type="button"
                      className="proj-btn"
                      disabled={!!expanded || !!controlling || !!activeStream.loadingError}
                      onClick={() => void controlActiveRun(action)}
                      title={action === 'pause' ? '停止新调度，等待在途步骤完成' : '复核恢复条件并继续本次运行'}
                    >
                      {action === 'resume' ? '继续' : phase === 'paused' ? '保持暂停' : '暂停'}
                    </button>
                  ))}
                <button
                  type="button"
                  className="proj-btn danger studio-terminate"
                  disabled={!!expanded || terminating}
                  title="终止当前工作流的根运行；用户终端与其他工作流不受影响"
                  onClick={() => void cancelActiveRun()}
                >
                  <Icon name="stop-fill" size={13} /> {terminating ? '终止中' : '终止'}
                </button>
              </div>
            ) : (
              <div className="studio-actions">
                {lastView?.status === 'failed' && <button type="button" className="proj-btn"
                  disabled={locked || !!controlling || activeState?.dirty} onClick={() => void inspectFailure()}>
                  检查并续跑
                </button>}
                <button
                  type="button"
                  className="proj-btn"
                  disabled={locked || !activeState || !activeState.canUndo || activeState.busy}
                  aria-label="撤销"
                  title="撤销（Ctrl / ⌘ + Z）"
                  onClick={() => actionsRef.current.get(activeId ?? '')?.undo()}
                >
                  <Icon name="arrow-counterclockwise" size={14} />
                </button>
                <button
                  type="button"
                  className="proj-btn"
                  disabled={locked || !activeState || !activeState.canRedo || activeState.busy}
                  aria-label="重做"
                  title="重做（Ctrl / ⌘ + Shift + Z）"
                  onClick={() => actionsRef.current.get(activeId ?? '')?.redo()}
                >
                  <Icon name="arrow-clockwise" size={14} />
                </button>
                <button
                  type="button"
                  className="proj-btn primary"
                  disabled={locked || !activeWorkflow || !activeState || activeState.busy}
                  title="保存当前工作流"
                  onClick={() => void actionsRef.current.get(activeId ?? '')?.save('save')}
                >
                  <Icon name="check-lg" size={13} /> {activeState?.dirty ? '保存*' : '保存'}
                </button>
                <button
                  type="button"
                  className="proj-btn studio-run-btn"
                  disabled={locked || !!starting || !activeWorkflow || !activeState || activeState.busy}
                  title={(
                    mode === 'starting'
                      ? '正在启动，请等待确认'
                      : activeState?.dirty
                        ? '保存当前工作流并运行'
                        : '运行已保存的工作流'
                  )}
                  onClick={() => startWorkflow()}
                >
                  <Icon name="play-fill" size={13} />{' '}
                  {mode === 'starting' ? '正在启动…' : activeState?.dirty ? '保存并运行' : '运行'}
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
                aria-labelledby={snapshot ? 'studio-snapshot-tab' : activeId ? 'studio-tab-' + activeId : undefined}
                hidden={!workspaceView}
              >
                <div className="studio-workarea">
                  <div className="studio-canvas-area">
                    <div className="studio-canvas-stage">
                      <div
                        className="studio-editor-pane"
                        hidden={!!snapshot || teamVisible}
                      >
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
                              <button
                                type="button"
                                className="proj-btn"
                                onClick={() => void reloadResources()}
                              >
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
                              const editing = active && !snapshot;
                              return (
                                <div
                                  key={id}
                                  className="studio-tab-pane main"
                                  data-editor-pane={id}
                                  hidden={!editing}
                                >
                                  <Editor
                                    key={id + ':' + (reloads[id] ?? 0)}
                                    initial={workflow}
                                    catalog={catalog!}
                                    types={nodeTypes!}
                                    project={editorProjectFor(workflow)}
                                    embedded
                                    visible={editing && !snapshot && !teamVisible}
                                    active={workspaceView && editing && !locked}
                                    pane={id}
                                    locked={active ? locked : !!overviews[id] || starting===id || !!project.runs.find(r=>r.workflowId===id && r.live!==false && isActivePhase(runPhase(r.status)))}
                                    allowLaunch={editing && mode === 'edit' && !teamVisible}
                                    projection={editing ? projection : undefined}
                                    navigation={editing ? (teamVisible ? null : navigation) : null}
                                    statusOverlay={editing ? editOverlay : undefined}
                                    onEnterNode={
                                      id === activeId
                                        ? (nodeId, kind, enterDraft) =>
                                            handleEditorEnter(id, nodeId, kind, enterDraft)
                                        : undefined
                                    }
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
                                : '可以新建空白工作流，也可以选择模板创建工作流。'}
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
                      </div>
                      {snapshot && (
                        snapshotLiveView && snapshotFrame ? (
                          <div className="studio-snapshot-pane" hidden={teamVisible}>
                            {!teamVisible && navigation}
                            <Canvas types={nodeTypes??{nodes:[],operators:[],tools:[]}} readOnly
                              graph={snapshotFrame.graph} onSelect={onSnapshotCanvasSelect} {...projection}/>
                          </div>
                        ) : (
                          <div className="studio-state studio-run-loading">
                            {snapshotStream.loadingError ? (
                              <>
                                <h2>无法读取运行快照</h2>
                                <p className="proj-alert" role="alert">
                                  {snapshotStream.loadingError}
                                </p>
                                <div className="studio-state-actions">
                                  <button
                                    type="button"
                                    className="proj-btn"
                                    onClick={() => setRetrySnapshot((value) => value + 1)}
                                  >
                                    重试
                                  </button>
                                  <button type="button" className="proj-btn" onClick={closeSnapshot}>
                                    返回
                                  </button>
                                </div>
                              </>
                            ) : (
                              <p role="status">正在读取只读快照…</p>
                            )}
                          </div>
                        )
                      )}
                      {teamWorkspace}
                      {!expanded && bottomCollapsed && (
                        <button
                          type="button"
                          className="proj-btn studio-bottom-restore"
                          onClick={() => updateBottomCollapsed(false)}
                        >
                          <Icon name="chevron-up" size={13} /> 展开底部面板
                        </button>
                      )}
                    </div>
                    {!snapshot && mode==='run' && activeStream.loadingError && (
                      <button className="proj-btn" onClick={()=>activeStream.refresh()}>重试 · {activeStream.loadingError}</button>
                    )}
                    {!expanded && <SideCard
                      collapsed={visibleCardCollapsed}
                      tab={cardTab}
                      project={project}
                      projectId={projectId}
                      catalog={catalog}
                      types={nodeTypes}
                      mode={mode}
                      inlineGraph={!localFrame ? local?.graph : undefined}
                      frames={snapshot?snapshotFrameList:runFrameList}
                      snapshot={!!snapshot}
                      locked={locked}
                      state={activeState}
                      actions={activeId ? actionsRef.current.get(activeId) : undefined}
                      runId={snapshot ? snapshot.runId : boundRunId}
                      view={cardView}
                      frameId={localFrame?.id??display.frameId}
                      selected={cardSelected}
                      edge={cardEdge}
                      lastView={mode === 'edit' || mode === 'starting' ? lastView : undefined}
                      refreshKey={
                        snapshot ? (snapshotLiveView?.version ?? 0) : (activeStreamView?.version ?? 0)
                      }
                      live={liveActive && activeStream.online}
                      online={activeStream.online}
                      fragments={activeStream.fragments}
                      gitRefreshKey={gitRefreshKey}
                      panelRef={card}
                      onTab={(tab) => {
                        followDiscussion.current = undefined;
                        updateCardTab(tab);
                      }}
                      onCollapse={() => {
                        followDiscussion.current = undefined;
                        if (teamVisible) updateTeamView({ cardOpen: false });
                        else updateCardCollapsed(true);
                      }}
                      onSelect={selectCardNode}
                      onEnter={enterViewNode}
                      team={teamCard}
                    />}
                    {!expanded && visibleCardCollapsed && (
                      <button
                        type="button"
                        className="studio-card-restore"
                        aria-label="展开右侧卡片"
                        title="展开右侧卡片"
                        onClick={() => teamVisible ? updateTeamView({ cardOpen: true }) : updateCardCollapsed(false)}
                      >
                        <Icon name="chevron-left" size={14} /> 卡片
                      </button>
                    )}
                    {!expanded && !snapshot && mode === 'run' && activeQuestion && activeId && (
                      <QuestionCard
                        key={questionCardKey(activeQuestion)}
                        item={activeQuestion}
                        workflowId={activeId}
                        canAnswer={activeStreamView?.live === true && !activeStream.loadingError && !terminating}
                        onClose={() => dismissQuestion(activeQuestion)}
                        onRefresh={refreshActiveRun}
                      />
                    )}
                  </div>
                </div>
                <BottomPanel
                  catalog={catalog}
                  collapsed={!!expanded || bottomCollapsed}
                  project={project}
                  projectId={projectId}
                  nodes={nodeTypes}
                  tab={bottomTab}
                  onTab={updateBottomTab}
                  onCollapse={() => updateBottomCollapsed(true)}
                  onOpenPage={goPage}
                  run={snapshot ? snapshotLiveView : activeStreamView}
                  snapshot={!!snapshot}
                  validation={mode === 'edit' ? activeState?.validation : undefined}
                  onOpenPending={openPendingItem}
                  onFocusRun={focusRun}
                />
              </section>
              {view === 'templates' && (
                resources && catalog && nodeTypes ? (
                  <WorkflowTemplates
                    project={project}
                    templates={resources.catalog.workflows}
                    catalog={catalog}
                    types={nodeTypes}
                    create={openNewWorkflow}
                    refresh={reloadResources}
                    error={resourcesError}
                  />
                ) : <div className="lib-page">{resourcesError || '正在读取工作流模板…'}
                  {resourcesError && <button className="proj-btn" onClick={reloadResources}>重试</button>}
                </div>
              )}
              {(view === 'agents' || editingAgent) && (
                <AgentLibrary hidden={view !== 'agents'} onEditing={setEditingAgent}
                  project={project} catalog={catalog} onReloadProject={reloadProject} />
              )}
              {view === 'tools' && (
                <ToolLibrary
                  projectId={projectId}
                  requestedTab={repair?.toolTab}
                  onRepairOpened={() => setRepair(undefined)}
                />
              )}
              {moduleSelection && catalog && nodeTypes && (
                <ModuleEditor
                  selection={moduleSelection}
                  editorRef={moduleEditor}
                  active={editingModule}
                  projectId={projectId}
                  catalog={catalog}
                  types={nodeTypes}
                  onClose={() => setModuleSelection(undefined)}
                  onSaved={reloadProject}
                />
              )}
              {view === 'modules' && !moduleSelection && (
                <ModuleLibrary
                  onEdit={setModuleSelection}
                  project={project}
                  catalog={catalog}
                  types={nodeTypes}
                  onReloadProject={reloadProject}
                />
              )}
              {view === 'runs' && !runId && !snapshot && (
                <RunHistory
                  projectId={projectId}
                  workflowNames={new Map(sidebarWorkflows.map((row) => [row.id, workflowDisplayName(row)]))}
                  onOpenRun={(id) => void openRunTarget(id)}
                  onOpenWorkflow={goWorkflow}
                />
              )}
            </>
          )}
        </div>
      </div>
      {!snapshot && pendingInteraction && mode !== 'snapshot' && (
        pendingInteraction.kind === 'shell_approval' ? (
          <ShellApproval
            key={pendingInteraction.id}
            item={pendingInteraction}
            queued={shellQueueCount}
            online={activeStream.online}
            forbidden={activeStreamView?.shell?.effective === 'deny'}
            automatic={activeStreamView?.shell?.effective === 'allow'}
            dismiss={() => setPendingTarget(undefined)}
            refresh={refreshActiveRun}
          />
        ) : (
          <PendingInteraction
            key={pendingInteraction.id}
            item={pendingInteraction}
            online={activeStream.online}
            onClose={() => setPendingTarget(undefined)}
            refresh={refreshActiveRun}
          />
        )
      )}
      {(settings || settingsRoute) && (
        <SettingsDialog
          initialPage={settings ?? (routeView === 'models' ? 'models' : 'project')}
          models={project ? (
            <ModelSettings
              providerToRepair={repair?.providerId}
              onRepairOpened={() => setRepair(undefined)}
              project={project}
              catalog={catalog}
              resourcesError={resourcesError}
              onReloadResources={reloadResources}
              onReloadProject={reloadProject}
              onProjectUpdate={(next) => setProject(next)}
            />
          ) : <p role="status">{projectError || '正在读取工程…'}</p>}
          trigger={settingsTrigger}
          onClose={() => {
            setRepair(undefined);
            setSettings(undefined);
            // Leaving settings from a run deep link returns to the workflow hash so a refresh
            // does not reopen the snapshot that settings closed.
            if (settingsRoute || runId) goWorkflow();
          }}
        >
          {project ? (
            <ProjectSettings
              projectId={projectId}
              project={project}
              catalog={catalog}
              tools={nodeTypes?.tools}
              onProjectUpdate={(next) => setProject(next)}
              onReloadProject={reloadProject}
              onReloadResources={reloadResources}
            />
          ) : (
            <p role="status">{projectError || '正在读取工程…'}</p>
          )}
        </SettingsDialog>
      )}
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
            if (workflowOrder.includes(id)) {
              const order = workflowOrder.filter((item) => item !== id);
              setWorkflowOrder(order);
              writePref(workflowOrderKey, JSON.stringify(order));
            }
            setProject((current) => current && {
              ...current,
              workflows: current.workflows.filter((workflow) => workflow.id !== id),
            });
            closeTabNow(id, view === 'workflow');
            void reloadProject().catch(() => undefined);
          }}
        />
      )}
      {templateSource && !locked && (
        <NewWorkflowDialog
          mode="template"
          trigger={menuButton}
          defaultName={templateSource.name}
          onClose={() => setTemplateSource(undefined)}
          onSubmitName={async name => {
            leaseGuard();
            if (resources?.catalog.workflows.some(row => row.value.name === name))
              throw Error('已有同名模板，请更换模板名称。');
            const { graph, layout } = templateSource;
            const saved = await workflowTemplateApi.create({ name, graph, layout });
            setResources(current => current && {
              ...current,
              catalog: { ...current.catalog, workflows: [...current.catalog.workflows, saved] },
            });
            notify(`已保存模板“${saved.value.name}”。`);
          }}
        />
      )}
      {recovery && !snapshot && activeStreamView?.live && recovery.runId === activeStreamView.id && (
        <RetryDialog preview={recovery} busy={!!controlling} onClose={() => setRecovery(undefined)}
          onRetry={id => void inspectFailure(id)} />
      )}
      {nameDialog && (
        <NewWorkflowDialog
          trigger={newWorkflowTrigger}
          defaultName={newWorkflowDefault}
          onClose={() => setNameDialog(undefined)}
          mode={nameDialog}
          templates={resources?.catalog.workflows}
          initialTemplate={nameDialog === 'create' ? initialTemplate : ''}
          onSubmitName={nameDialog === 'create' ? createWorkflow : async (name) => {
            if (activeId && name !== newWorkflowDefault) actionsRef.current.get(activeId)?.rename(name);
          }}
        />
      )}
      {skillPrompt && <SkillChoices choices={skillPrompt.choices} error={skillPrompt.error} busy={!!starting} repair={'#'+projectPageHash(projectId,'tools')} onClose={()=>setSkillPrompt(undefined)} start={picked=>startTextRun(skillPrompt.workflowId,picked)}/>}
    </div>
  );
}
