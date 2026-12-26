import type { ReactNode, RefObject } from 'react';
import type {
  Catalog,
  Graph,
  ProjectInfo,
  PublicFrame,
  Resource,
  Workflow,
} from '@weave/contracts';
import { ChevronLeftIcon, ChevronUpIcon, PlusIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TabsContent } from '@/components/ui/tabs';
import type { NodeCatalog } from '../../api/index';
import type { ModuleEditorHandle, ModuleSelection } from '../../library/ModuleEditor';
import AgentLibrary from '../../library/AgentLibrary';
import ModelSettings from '../../library/ModelSettings';
import ModuleEditor from '../../library/ModuleEditor';
import ModuleLibrary from '../../library/ModuleLibrary';
import RunHistory from '../../library/RunHistory';
import ToolLibrary from '../../library/ToolLibrary';
import WorkflowTemplates from '../../library/WorkflowTemplates';
import type { TeamCardProps } from '../SideCard';
import SideCard, { type CardTab } from '../SideCard';
import BottomPanel, { type BottomTab } from '../BottomPanel';
import type { ProjectGitState } from '../ProjectGit';
import type { QuestionItem } from '../../approval/questionQueue';
import QuestionCard, { questionCardKey } from '../../approval/QuestionCard';
import type { OverviewState } from '../../workflow/WorkflowOverview';
import Canvas, { type CanvasProps } from '../../workflow/Canvas';
import Editor, {
  type EditorActions,
  type EditorProject,
  type EditorState,
} from '../../workflow/Editor';
import type { NodeOverlay } from '../../workflow/nodeStatus';
import type { RunSnapshot } from '../../run/types';
import type { useRunSnapshot } from '../../run/useRunSnapshot';
import type { NavigationOutcome } from '../navigation';
import type { BottomPending } from '../bottomLogic';
import type { RepairTarget } from '../dependencyRepair';
import type { ProjectPageView, ProjectView } from '../logic';
import type { RunFocus } from '../../run/types';
import { isActivePhase, runPhase, type WorkbenchMode } from '../runBinding';

export type WorkbenchMainModel = {
  view: ProjectView;
  projectId: string;
  project?: ProjectInfo;
  projectError: string;
  onRetryProject: () => void;
  onWelcome: () => Promise<NavigationOutcome> | NavigationOutcome;
  resources?: { catalog: Catalog; types: NodeCatalog };
  resourcesError: string;
  catalog?: Catalog;
  nodeTypes?: NodeCatalog;
  reloadResources: () => Promise<void>;
  openTabs: string[];
  workflowsById: Map<string, Resource<Workflow>>;
  workflowNames: Map<string, string>;
  card: RefObject<HTMLElement | null>;
  activeId?: string;
  snapshot?: { runId: string };
  snapshotLiveView?: RunSnapshot;
  snapshotFrame?: PublicFrame;
  snapshotLoadingError?: string;
  snapshotFrameList: PublicFrame[];
  onRetrySnapshot: () => void;
  closeSnapshot: () => void;
  teamVisible: boolean;
  teamWorkspace: ReactNode;
  navigation: ReactNode;
  projection?: Partial<CanvasProps>;
  expanded: boolean;
  starting?: string;
  locked: boolean;
  reloads: Record<string, number>;
  editorProjectFor: (workflow: Resource<Workflow>) => EditorProject;
  handleEditorEnter: (
    workflowId: string,
    nodeId: string,
    kind: 'subgraph' | 'module' | 'call' | 'supervisor',
    enterDraft: () => void,
  ) => void;
  updateEditorState: (id: string, next: EditorState) => void;
  bindActionsFor: (id: string) => (actions: EditorActions | undefined) => void;
  overviews: Record<string, OverviewState | undefined>;
  activeState?: EditorState;
  activeActions?: EditorActions;
  editOverlay?: Map<string, NodeOverlay>;
  mode: WorkbenchMode;
  workspaceView: boolean;
  bottomCollapsed: boolean;
  bottomTab: BottomTab;
  updateBottomCollapsed: (collapsed: boolean) => void;
  updateBottomTab: (tab: BottomTab) => void;
  goPage: (view: ProjectPageView, repair?: RepairTarget) => void;
  openPendingItem: (item: BottomPending) => void;
  focusRun: (runId: string, focus?: RunFocus) => void;
  git: ProjectGitState;
  gitRefreshKey: number;
  activeStream: ReturnType<typeof useRunSnapshot>;
  activeStreamView?: RunSnapshot;
  liveActive: boolean;
  boundRunId?: string;
  lastView?: RunSnapshot;
  cardTab: CardTab;
  visibleCardCollapsed: boolean;
  cardSelected?: string;
  cardEdge?: number;
  cardView?: RunSnapshot;
  cardFrames: PublicFrame[];
  inlineGraph?: Graph;
  localFrameId?: string;
  displayFrameId?: string;
  cardLive: boolean;
  cardOnline: boolean;
  teamCard?: TeamCardProps;
  activeQuestion?: QuestionItem;
  terminating: boolean;
  dismissQuestion: (item: QuestionItem) => void;
  refreshActiveRun: () => void;
  onCardTab: (tab: CardTab) => void;
  onCardCollapse: () => void;
  onRestoreCard: () => void;
  onSnapshotCanvasSelect: (node?: string) => void;
  enterViewNode: (id: string) => void;
  selectCardNode: (node?: string) => void;
  editingAgent: boolean;
  setEditingAgent: (value: boolean) => void;
  moduleSelection?: ModuleSelection;
  moduleEditor: RefObject<ModuleEditorHandle | null>;
  editingModule: boolean;
  setModuleSelection: (selection: ModuleSelection | undefined) => void;
  repair?: RepairTarget;
  setRepair: (repair: RepairTarget | undefined) => void;
  openWorkflow: (id: string) => void;
  openNewWorkflow: (trigger?: HTMLElement | null, templateId?: string) => void;
  openRunTarget: (runId: string, focus?: RunFocus, options?: { fromRoute?: boolean }) => Promise<void>;
  goWorkflow: () => void;
  reloadProject: () => Promise<unknown>;
};

const stateClass =
  'studio-state m-auto flex max-w-[540px] flex-col gap-2.5 px-5 py-7 text-sm leading-relaxed text-muted-foreground';
const stateTitleClass = 'text-[17px] font-semibold leading-snug text-foreground';
const stateActionsClass = 'studio-state-actions mt-1 flex flex-wrap gap-2';

function StateBlock({
  title,
  error,
  actions,
  role,
  children,
}: {
  title?: string;
  error?: string;
  actions?: ReactNode;
  role?: 'status';
  children?: ReactNode;
}) {
  if (!title && !error && children) {
    return (
      <p className={stateClass} role={role}>
        {children}
      </p>
    );
  }
  return (
    <div className={stateClass}>
      {title && <h2 className={stateTitleClass}>{title}</h2>}
      {error && (
        <p className="m-0 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {children}
      {actions && <div className={stateActionsClass}>{actions}</div>}
    </div>
  );
}

export default function WorkbenchMain({ model }: { model: WorkbenchMainModel }) {
  const {
    view,
    projectId,
    project,
    projectError,
    onRetryProject,
    onWelcome,
    resources,
    resourcesError,
    catalog,
    nodeTypes,
    reloadResources,
    openTabs,
    workflowsById,
    workflowNames,
    activeId,
    snapshot,
    snapshotLiveView,
    snapshotFrame,
    snapshotLoadingError,
    snapshotFrameList,
    onRetrySnapshot,
    closeSnapshot,
    teamVisible,
    teamWorkspace,
    navigation,
    projection,
    expanded,
    starting,
    locked,
    reloads,
    editorProjectFor,
    handleEditorEnter,
    updateEditorState,
    bindActionsFor,
    overviews,
    activeState,
    activeActions,
    editOverlay,
    mode,
    workspaceView,
    bottomCollapsed,
    bottomTab,
    updateBottomCollapsed,
    updateBottomTab,
    goPage,
    openPendingItem,
    focusRun,
    git,
    gitRefreshKey,
    activeStream,
    activeStreamView,
    liveActive,
    boundRunId,
    lastView,
    cardTab,
    visibleCardCollapsed,
    cardSelected,
    cardEdge,
    cardView,
    card,
    cardFrames,
    inlineGraph,
    localFrameId,
    displayFrameId,
    cardLive,
    cardOnline,
    teamCard,
    activeQuestion,
    terminating,
    dismissQuestion,
    refreshActiveRun,
    onCardTab,
    onCardCollapse,
    onRestoreCard,
    onSnapshotCanvasSelect,
    enterViewNode,
    selectCardNode,
    editingAgent,
    setEditingAgent,
    moduleSelection,
    moduleEditor,
    editingModule,
    setModuleSelection,
    repair,
    setRepair,
    openWorkflow,
    openNewWorkflow,
    openRunTarget,
    goWorkflow,
    reloadProject,
  } = model;

  return (
    <div className="studio-content flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
      {!project ? (
        !projectError ? (
          <StateBlock role="status">正在读取工程…</StateBlock>
        ) : (
          <StateBlock
            title="无法打开工程"
            error={projectError}
            actions={
              <>
                <Button type="button" variant="outline" onClick={onRetryProject}>
                  重试
                </Button>
                <Button type="button" variant="outline" onClick={onWelcome}>
                  返回欢迎页
                </Button>
              </>
            }
          />
        )
      ) : (
        <>
          <section
            className="studio-workspace relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background [&[hidden]]:hidden"
            id="studio-editor-panel"
            hidden={!workspaceView}
          >
            <div className="studio-workarea flex min-h-0 min-w-0 flex-1">
              <div className="studio-canvas-area relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background isolation-isolate [--studio-card-inset:12px] [--studio-bottom-restore-offset:14px] [--studio-bottom-restore-height:28px] [--studio-bottom-restore-clearance:calc(var(--studio-bottom-restore-offset)+var(--studio-bottom-restore-height)+8px)]">
                <div className="studio-canvas-stage relative flex min-h-0 min-w-0 flex-1">
                  <div
                    className="studio-editor-pane relative flex min-h-0 min-w-0 flex-1 overflow-hidden [--studio-card-inset:12px] max-[720px]:[--studio-card-inset:8px]"
                    hidden={!!snapshot || teamVisible}
                  >
                    {!resources && !resourcesError ? (
                      <StateBlock role="status">正在读取节点目录与本机资源…</StateBlock>
                    ) : resourcesError ? (
                      <StateBlock
                        title="无法进入编辑器"
                        error={resourcesError}
                        actions={
                          <Button type="button" variant="outline" onClick={() => void reloadResources()}>
                            重试
                          </Button>
                        }
                      />
                    ) : openTabs.length && resources ? (
                      <div className="studio-canvas-stack flex min-h-0 min-w-0 flex-1 overflow-hidden">
                        {openTabs.map((id) => {
                          const workflow = workflowsById.get(id);
                          if (!workflow) return null;
                          const active = id === activeId;
                          const editing = active && !snapshot;
                          return (
                            <TabsContent
                              key={id}
                              value={id}
                              keepMounted
                              className="studio-tab-pane main relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card [&[hidden]]:hidden"
                              data-editor-pane={id}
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
                                locked={
                                  active
                                    ? locked
                                    : !!overviews[id] ||
                                      starting === id ||
                                      !!project.runs.find(
                                        (r) =>
                                          r.workflowId === id &&
                                          r.live !== false &&
                                          isActivePhase(runPhase(r.status)),
                                      )
                                }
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
                            </TabsContent>
                          );
                        })}
                      </div>
                    ) : (
                      <StateBlock
                        title={
                          project.workflows.length ? '没有打开的工作流标签' : '这个工程还没有工作流'
                        }
                        actions={
                          <>
                            {project.workflows.length > 0 && (
                              <Button
                                type="button"
                                variant="outline"
                                onClick={() => openWorkflow(project.workflows[0].id)}
                              >
                                打开首个工作流
                              </Button>
                            )}
                            <Button
                              type="button"
                              onClick={(event) => openNewWorkflow(event.currentTarget)}
                            >
                              <PlusIcon data-icon="inline-start" aria-hidden="true" />
                              新建工作流
                            </Button>
                          </>
                        }
                      >
                        {project.workflows.length
                          ? '从左侧“工作流”列表打开一个标签；关闭标签不会删除工作流文件。'
                          : '可以新建空白工作流，也可以选择模板创建工作流。'}
                      </StateBlock>
                    )}
                  </div>
                  {snapshot &&
                    (snapshotLiveView && snapshotFrame ? (
                      <div
                        className="studio-snapshot-pane relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background [&[hidden]]:hidden"
                        hidden={teamVisible}
                      >
                        {!teamVisible && navigation}
                        <Canvas
                          types={nodeTypes ?? { nodes: [], operators: [], tools: [] }}
                          readOnly
                          graph={snapshotFrame.graph}
                          onSelect={onSnapshotCanvasSelect}
                          {...projection}
                        />
                      </div>
                    ) : (
                      <div className={`${stateClass} studio-run-loading flex-1`}>
                        {snapshotLoadingError ? (
                          <>
                            <h2 className={stateTitleClass}>无法读取运行快照</h2>
                            <p className="m-0 text-sm text-destructive" role="alert">
                              {snapshotLoadingError}
                            </p>
                            <div className={stateActionsClass}>
                              <Button type="button" variant="outline" onClick={onRetrySnapshot}>
                                重试
                              </Button>
                              <Button type="button" variant="outline" onClick={closeSnapshot}>
                                返回
                              </Button>
                            </div>
                          </>
                        ) : (
                          <p role="status">正在读取只读快照…</p>
                        )}
                      </div>
                    ))}
                  {teamWorkspace}
                  {!expanded && bottomCollapsed && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="studio-bottom-restore absolute bottom-3.5 left-1/2 z-10 h-7 -translate-x-1/2 px-2 text-xs shadow-sm"
                      onClick={() => updateBottomCollapsed(false)}
                    >
                      <ChevronUpIcon data-icon="inline-start" aria-hidden="true" />
                      展开底部面板
                    </Button>
                  )}
                </div>
                {!snapshot && mode === 'run' && activeStream.loadingError && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="absolute top-3 left-1/2 z-20 max-w-[min(420px,calc(100%-32px))] -translate-x-1/2 shadow-sm"
                    onClick={() => void activeStream.refresh()}
                  >
                    重试 · {activeStream.loadingError}
                  </Button>
                )}
                {!expanded && (
                  <SideCard
                    collapsed={visibleCardCollapsed}
                    tab={cardTab}
                    project={project}
                    projectId={projectId}
                    catalog={catalog}
                    types={nodeTypes}
                    mode={mode}
                    inlineGraph={inlineGraph}
                    frames={cardFrames}
                    snapshot={!!snapshot}
                    locked={locked}
                    state={activeState}
                    actions={activeActions}
                    runId={snapshot ? snapshot.runId : boundRunId}
                    view={cardView}
                    frameId={localFrameId ?? displayFrameId}
                    selected={cardSelected}
                    edge={cardEdge}
                    lastView={mode === 'edit' || mode === 'starting' ? lastView : undefined}
                    refreshKey={
                      snapshot ? (snapshotLiveView?.version ?? 0) : (activeStreamView?.version ?? 0)
                    }
                    live={cardLive}
                    online={cardOnline}
                    fragments={activeStream.fragments}
                    gitRefreshKey={gitRefreshKey}
                    panelRef={card}
                    onTab={onCardTab}
                    onCollapse={onCardCollapse}
                    onSelect={selectCardNode}
                    onEnter={enterViewNode}
                    team={teamCard}
                  />
                )}
                {!expanded && visibleCardCollapsed && (
                  <Button
                    type="button"
                    variant="outline"
                    className="studio-card-restore absolute top-[var(--studio-card-inset)] right-[var(--studio-card-inset)] z-[15] inline-flex h-auto min-h-[30px] items-center gap-1.5 rounded-[9px] bg-card px-2.5 py-1 text-xs shadow-sm hover:border-primary/40 hover:bg-primary/10 hover:text-primary"
                    aria-label="展开右侧卡片"
                    title="展开右侧卡片"
                    onClick={onRestoreCard}
                  >
                    <ChevronLeftIcon data-icon="inline-start" aria-hidden="true" />
                    卡片
                  </Button>
                )}
                {!expanded &&
                  !snapshot &&
                  mode === 'run' &&
                  activeQuestion &&
                  activeId && (
                    <QuestionCard
                      key={questionCardKey(activeQuestion)}
                      item={activeQuestion}
                      workflowId={activeId}
                      canAnswer={
                        activeStreamView?.live === true &&
                        !activeStream.loadingError &&
                        !terminating
                      }
                      onClose={() => dismissQuestion(activeQuestion)}
                      onRefresh={refreshActiveRun}
                    />
                  )}
              </div>
            </div>
            <BottomPanel
              catalog={catalog}
              git={git}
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
              onRefreshRun={refreshActiveRun}
              onOpenPending={openPendingItem}
              onFocusRun={focusRun}
            />
          </section>
          {view === 'templates' &&
            (resources && catalog && nodeTypes ? (
              <WorkflowTemplates
                project={project}
                templates={resources.catalog.workflows}
                catalog={catalog}
                types={nodeTypes}
                create={openNewWorkflow}
                refresh={reloadResources}
                error={resourcesError}
              />
            ) : (
              <div className="lib-page flex-1 p-4 text-sm text-muted-foreground">
                {resourcesError || '正在读取工作流模板…'}
                {resourcesError && (
                  <Button type="button" variant="outline" onClick={() => void reloadResources()}>
                    重试
                  </Button>
                )}
              </div>
            ))}
          {(view === 'agents' || editingAgent) && (
            <AgentLibrary
              hidden={view !== 'agents'}
              onEditing={setEditingAgent}
              project={project}
              catalog={catalog}
              onReloadProject={reloadProject}
            />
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
          {view === 'runs' && !snapshot && (
            <RunHistory
              projectId={projectId}
              workflowNames={workflowNames}
              onOpenRun={(id) => void openRunTarget(id)}
              onOpenWorkflow={goWorkflow}
            />
          )}
        </>
      )}
    </div>
  );
}
