import type { PublicFrame } from '@weave/contracts';
import { useLayoutEffect, useMemo, useState, type ReactNode, type RefObject } from 'react';
import type { Catalog, Kind, ProjectInfo } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import type { EditorActions, EditorState } from '../workflow/Editor';
import PromptPreview from '../library/PromptPreview';
import { resolveAgentDefinition } from '../library/agentLogic';
import { Properties, PropertyHeading } from '../workflow/Properties';
import { titleFor } from '../workflow/graph';
import { nodeRefs } from './bottomLogic';
import {
  BoxesIcon,
  CirclePlayIcon,
  GitBranchIcon,
  ListTodoIcon,
  MessagesSquareIcon,
  SlidersHorizontalIcon,
  UsersIcon,
  type LucideIcon,
} from 'lucide-react';
import { paletteKind } from '../workflow/teamNodes';
import { CardPanel, NodeDirectory } from './CardPanel';
import RunInspector, { RunEmptyState } from '../run/RunInspector';
import { TeamEdgeInspector, TeamRunInspector, type TeamSideContext } from '../run/TeamInspector';
import { TeamDetails, TeamMessages, TeamTaskList } from '../run/TeamWorkspace';
import type { TeamDependencyEdge, TeamNodeModel, TeamTab, TeamViewState } from '../run/teamLogic';
import type { RunSnapshot } from '../run/types';
import type { FragmentStore } from '../conversation/discussionRows';
import { lastRunStatuses, nodeStatuses } from '../workflow/nodeStatus';
import type { WorkbenchMode } from './runBinding';
import GitChanges from './GitChanges';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
} from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';

export type CardTab = 'nodes' | 'properties' | 'run' | 'git';

export type TeamCardProps = {
  context: TeamSideContext;
  state: TeamViewState;
  annotation?: string;
  onChange: (patch: Partial<TeamViewState>) => void;
  selected?: TeamNodeModel;
  edge?: TeamDependencyEdge;
};

type TabItem<T> = {
  id: T;
  label: string;
  title: string;
  icon: LucideIcon;
};

const teamTabs: TabItem<TeamTab>[] = [
  { id: 'run', label: '运行', title: '节点执行过程', icon: CirclePlayIcon },
  { id: 'team', label: '团队', title: '团队成员', icon: UsersIcon },
  { id: 'tasks', label: '任务', title: '共享任务板', icon: ListTodoIcon },
  { id: 'messages', label: '消息', title: '团队消息', icon: MessagesSquareIcon },
];

export const cardTabs: TabItem<CardTab>[] = [
  { id: 'nodes', label: '节点', title: '节点目录', icon: BoxesIcon },
  { id: 'properties', label: '属性', title: '节点属性', icon: SlidersHorizontalIcon },
  { id: 'run', label: '运行', title: '节点执行过程', icon: CirclePlayIcon },
  { id: 'git', label: 'Git', title: 'Git 变更', icon: GitBranchIcon },
];

/** Tabs available in each mode; Git is hidden while viewing a read-only snapshot. */
export function visibleCardTabs(snapshot: boolean): CardTab[] {
  return snapshot ? ['nodes', 'properties', 'run'] : ['nodes', 'properties', 'run', 'git'];
}

type Props = {
  inlineGraph?:import('@weave/contracts').Graph;
  frames?:PublicFrame[];
  collapsed: boolean;
  tab: CardTab;
  project: ProjectInfo;
  projectId: string;
  catalog?: Catalog;
  types?: NodeCatalog;
  mode: WorkbenchMode;
  /** True while the canvas shows a read-only snapshot. */
  snapshot: boolean;
  locked: boolean;
  /** Draft/editor state (edit mode). */
  state?: EditorState;
  actions?: EditorActions;
  /** Execution context (run/snapshot mode, or the last round in edit mode). */
  runId?: string;
  view?: RunSnapshot;
  frameId?: string;
  selected?: string;
  edge?: number;
  /** Last completed round bound to the active workflow; shown in edit mode. */
  lastView?: RunSnapshot;
  refreshKey: number;
  live: boolean;
  online: boolean;
  fragments?: FragmentStore;
  gitRefreshKey: number;
  panelRef: RefObject<HTMLElement | null>;
  onTab: (tab: CardTab) => void;
  onCollapse: () => void;
  onSelect: (node?: string) => void;
  /** Enter a node from the read-only properties card, like double-clicking it on the canvas. */
  onEnter?: (nodeId: string) => void;
  /** Team view overrides the card body with TeamInspector / TeamEdgeInspector. */
  team?: TeamCardProps;
  /** Run-page entry into the main-canvas team view for a selected supervisor node. */
};

const nodeGroups: Record<Kind, string> = {
  start: '基础',
  end: '基础',
  note: '基础',
  agent: 'Agent',
  memory: '记忆池',
  tool: '工具',
  module: '模块',
  subgraph: '流程控制',
  call: '流程控制',
  condition: '流程控制',
  branch: '流程控制',
  merge: '流程控制',
  wait: '流程控制',
  loop: '流程控制',
  constant: '输入与输出',
  input: '输入与输出',
  file: '输入与输出',
  directory: '输入与输出',
  result: '输入与输出',
  text: '数据处理',
  template: '数据处理',
  concat: '数据处理',
  extract: '数据处理',
  question: '人工交互',
  confirm: '人工交互',
};

function NodesTab({
  types,
  state,
  actions,
  folded,
  onToggle,
  snapshot,
  locked,
}: {
  types?: NodeCatalog;
  state?: EditorState;
  actions?: EditorActions;
  folded: string[];
  onToggle: (label: string) => void;
  snapshot: boolean;
  locked: boolean;
}) {
  if (snapshot)
    return (
      <Empty className="studio-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <BoxesIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyDescription>
            只读快照不显示添加节点目录；可在画布上选择节点查看属性与运行过程。
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  if (!types || !state || !actions)
    return (
      <Empty className="studio-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Spinner />
          </EmptyMedia>
          <EmptyDescription>节点目录尚未就绪，请稍候。</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  const order = [...new Set(Object.values(nodeGroups))];
  const items = types.nodes.map((node,index) => {
    const discussion=node.type==='module'&&!!node.defaults?.kind;
    const execution=node.defaults?.sourceId==='task-execution'||(node.type==='agent'&&!!node.defaults?.mode);
    const label = execution?'编排执行':discussion?'群聊讨论':node.type==='module'?'自定义模块':nodeGroups[node.type] ?? '其他';
    const title = node.type==='condition'?'条件判断':titleFor(node);

    if (!order.includes(label)) order.push(label);
    return { group: label, title, type: node.type === 'tool' || node.type === 'module' ? undefined : paletteKind(node),
      keywords: node.name + ' ' + node.type, add: () => actions.addNode(index), index };
  }).sort((a,b) => order.indexOf(a.group)-order.indexOf(b.group));
  return <NodeDirectory items={items} disabled={locked} folded={folded} onToggle={onToggle} dragType="application/weave" />;
}

function PropertiesTab({
  projectId,
  catalog,
  types,
  state,
  actions,
  onEnter,
  readonly,
  runNode,
  frame,
  selected,
  mode,
}: {
  projectId: string;
  catalog?: Catalog;
  types?: NodeCatalog;
  state?: EditorState;
  actions?: EditorActions;
  onEnter?: (nodeId: string) => void;
  readonly: boolean;
  runNode?: { id: string; type: string; label?: string; config: Record<string, unknown> };
  frame?: import('@weave/contracts').PublicFrame;
  selected?: string;
  mode: WorkbenchMode;
}) {
  if (!catalog || !types)
    return (
      <Empty className="studio-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Spinner />
          </EmptyMedia>
          <EmptyDescription>编辑器尚未就绪。</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  if (mode === 'edit' || mode === 'starting') {
    if (!state || !actions)
      return (
        <Empty className="studio-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Spinner />
            </EmptyMedia>
            <EmptyDescription>编辑器尚未就绪。</EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    if (!state.node || (state.node.type === 'memory' && state.selection.length <= 1))
      return (
        <Empty className="studio-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SlidersHorizontalIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyDescription>在画布上选择一个节点后，这里会显示它的属性与端口。</EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    const connected = Object.fromEntries(
      state.graph.edges
        .filter((edge) => edge.kind === 'data' && edge.to[0] === state.node!.id)
        .map((edge) => [edge.to[1], true]),
    );
    const definition =
      state.node.type === 'agent'
        ? resolveAgentDefinition(state.node.config, catalog['agent-templates'])
        : undefined;
    return (
      <div className="stack studio-card-stack flex flex-col gap-3">
        {state.selection.length > 1 ? (
          <h3 className="m-0 mb-1 text-[13px] font-semibold text-foreground">
            已选 {state.selection.length} 个节点
          </h3>
        ) : (
          <>
            <PropertyHeading id={state.node.id} />
            <Properties
              node={state.node}
              nodes={state.graph.nodes}
              deletePort={actions.deletePort}
              types={types}
              catalog={catalog}
              connected={connected}
              edges={state.graph.edges}
              enter={() => actions.enter(state.node!.id)}
              change={(value, edges) => actions.updateNode(value, edges)}
              readOnly={readonly}
            />
            {definition && (
              <PromptPreview
                projectId={projectId}
                value={{ definition, graph: state.graph, nodeId: state.node.id }}
              />
            )}
          </>
        )}
        {!readonly && (
          <div className="row property-actions flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => actions.duplicateSelected()}>
              复制节点
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={state.busy} onClick={actions.addLink}>
              添加连线
            </Button>
            <Button type="button" size="sm" variant="destructive" onClick={() => actions.removeSelected()}>
              删除节点
            </Button>
          </div>
        )}
      </div>
    );
  }
  // Running / snapshot / viewing an execution frame: show the run-time public config read-only.
  if (!runNode || !frame)
    return (
      <Empty className="studio-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SlidersHorizontalIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyDescription>在画布上选择一个节点后，这里会显示运行时的公开配置。</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  if (runNode.type === 'memory' && (selected ?? '') !== '')
    return (
      <Empty className="studio-empty">
        <EmptyHeader>
          <EmptyDescription>记忆池的访问授权可在运行过程中通过画布查看。</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  const connected = Object.fromEntries(
    frame.graph.edges
      .filter((edge) => edge.kind === 'data' && edge.to[0] === runNode.id)
      .map((edge) => [edge.to[1], true]),
  );
  return (
    <div className="stack studio-card-stack flex flex-col gap-3">
      <PropertyHeading id={runNode.id} running />
      <small>
        {readonly ? '以下为当时公开配置，只读。' : '以下为本次执行使用的配置，只读；修改草稿请回到编辑状态。'}
      </small>
      <Properties
        node={runNode as never}
        types={types}
        catalog={catalog}
        connected={connected}
        edges={frame.graph.edges}
        enter={() => onEnter?.(runNode.id)}
        change={() => undefined}
        readOnly
      />
    </div>
  );
}

type CardFrameProps<T extends CardTab | TeamTab> = Pick<Props, 'collapsed' | 'panelRef' | 'onCollapse'> & {
  id: string;
  tabs: TabItem<T>[];
  activeTab: T;
  onTab: (tab: T) => void;
  teamView?: boolean;
  /** Per-tab panel content; every panel stays mounted and the active one is visible. */
  renderPanels: (folded: string[], onToggle: (label: string) => void) => Partial<Record<T, ReactNode>>;
};

function CardFrame<T extends CardTab | TeamTab>({
  id, teamView, tabs, activeTab, collapsed, panelRef, onTab, onCollapse, renderPanels,
}: CardFrameProps<T>) {
  const [folded, setFolded] = useState<string[]>([]);
  function toggleGroup(label: string) {
    setFolded((groups) =>
      groups.includes(label) ? groups.filter((group) => group !== label) : [...groups, label],
    );
  }

  return (
    <CardPanel
      id={id}
      tabs={tabs}
      activeTab={activeTab}
      collapsed={collapsed}
      panelRef={panelRef}
      teamView={teamView}
      label={teamView ? '团队运行卡片' : id === 'studio-card' ? '节点、属性、运行与 Git 卡片' : '模块节点与属性卡片'}
      onTab={onTab}
      onCollapse={onCollapse}
      panels={renderPanels(folded, toggleGroup)}
    />
  );
}

export function ModuleCardPanel({
  projectId, catalog, tab, collapsed, panelRef, onTab, onCollapse, types, state, actions, locked,
}: Pick<Props, 'projectId' | 'catalog' | 'tab' | 'collapsed' | 'panelRef' | 'onTab' | 'onCollapse' |
  'types' | 'state' | 'actions' | 'locked'>) {
  return (
    <CardFrame
      id="module-card"
      tabs={cardTabs.filter(({ id }) => id === 'nodes' || id === 'properties')}
      activeTab={tab}
      collapsed={collapsed}
      panelRef={panelRef}
      onTab={onTab}
      onCollapse={onCollapse}
      renderPanels={(folded, onToggle) => ({
        nodes: (
          <NodesTab
            types={types}
            state={state}
            actions={actions}
            folded={folded}
            onToggle={onToggle}
            snapshot={false}
            locked={locked}
          />
        ),
        properties: (
          <PropertiesTab
            projectId={projectId}
            catalog={catalog}
            types={types}
            state={state}
            actions={actions}
            readonly={locked}
            mode="edit"
          />
        ),
      })}
    />
  );
}

export default function SideCard({
  frames,inlineGraph,
  collapsed,
  tab,
  project,
  projectId,
  catalog,
  types,
  mode,
  snapshot,
  locked,
  state,
  actions,
  view,
  frameId,
  selected,
  edge,
  lastView: previousView,
  refreshKey,
  live,
  online,
  fragments,
  gitRefreshKey,
  panelRef,
  onTab,
  onCollapse,
  onSelect,
  onEnter,
  team,
}: Props) {
  const tabs = useMemo(() => cardTabs.filter((item) => visibleCardTabs(snapshot).includes(item.id)), [snapshot]);
  const activeTab = tabs.some((item) => item.id === tab) ? tab : 'properties';
  // The question card is a sibling. Reserve the actual width after responsive clamping.
  useLayoutEffect(() => {
    const card = panelRef.current;
    const area = card?.parentElement;
    if (!card || !area) return;
    const observer = new ResizeObserver(() => {
      area.style.setProperty('--card-space', card.offsetWidth + 'px');
    });
    observer.observe(card);
    return () => {
      observer.disconnect();
      area.style.removeProperty('--card-space');
    };
  }, [panelRef]);
  // A new team node, dependency edge, plan or generation starts a new reading target. Reset the
  // card scroll to its heading while leaving the position untouched for live updates of the same
  // selection.
  const teamSelectionKey = team
    ? [
        team.context.runId ?? '',
        team.context.frameId,
        team.context.owner,
        team.state.tab,
        team.context.source,
        team.context.plan?.version ?? '',
        team.context.team?.id ?? '',
        team.edge?.key ?? team.selected?.id ?? 'empty',
      ].join('|')
    : '';
  useLayoutEffect(() => {
    if (!teamSelectionKey) return;
    panelRef.current?.querySelector<HTMLElement>('.studio-card-body')?.scrollTo({ top: 0 });
  }, [teamSelectionKey, panelRef]);
  const needsFrame = !team && (activeTab === 'properties' || (activeTab === 'run' && !collapsed));
  const lastView = needsFrame ? previousView : undefined;
  const root = needsFrame ? view?.graph : undefined;
  const frame = useMemo(() => {
    if (!root || !view) return undefined;
    if (!frameId) return root;
    return frames?.find(f=>f.id===frameId)??root;
  }, [root, view, frameId,frames]);
  const runNode = frame?.graph.nodes.find((node) => node.id === selected);
  const overlays = useMemo(() => {
    if (!root || !view) return undefined;
    return nodeStatuses(frame ?? view.graph, view.interactions);
  }, [view, frame, root]);
  const lastOverlays = useMemo(() => {
    if (!lastView || (mode !== 'edit' && mode !== 'starting') || !state) return undefined;
    return lastRunStatuses(lastView, state.graph);
  }, [lastView, mode, state]);
  const selectedOverlay = useMemo(() => {
    if (!view || !selected) return undefined;
    return overlays?.get(selected);
  }, [overlays, selected, view]);
  const lastSelectedOverlay = useMemo(() => {
    if (!lastView || !selected) return undefined;
    return lastOverlays?.get(selected);
  }, [lastOverlays, selected, lastView]);
  // Selecting a node inside a previous subgraph still resolves its latest-round slot/frame.
  const lastSelectedFrame = useMemo(() => {
    if (!lastView || !selected) return lastView?.graph;
    if (lastView.graph.slots.some((slot) => slot.node === selected)) return lastView.graph;
    const seen = new Set<string>();
    const visit = (current: import('@weave/contracts').PublicFrame): import('@weave/contracts').PublicFrame | undefined => {
      if (seen.has(current.id)) return undefined;
      seen.add(current.id);
      if (current.graph.nodes.some((node) => node.id === selected)) return current;
      for (const slot of current.slots ?? []) {
        if (!slot.child) continue;
        const found = visit(slot.child);
        if (found) return found;
      }
      return undefined;
    };
    return visit(lastView.graph) ?? lastView.graph;
  }, [lastView, selected]);
  const hasLast = !!lastView && (mode === 'edit' || mode === 'starting');

  if (team) {
    const { context, selected, edge, state: teamState, onChange } = team;
    const { board, plan, team: generation, preview, model } = context;
    const currentTab = teamState.tab ?? 'run';
    const teamPanels: Partial<Record<TeamTab, ReactNode>> = {
      run: edge ? (
        <TeamEdgeInspector context={context} edge={edge} />
      ) : selected ? (
        <TeamRunInspector
          key={teamSelectionKey}
          context={context}
          selected={selected}
          active={!collapsed && currentTab === 'run'}
        />
      ) : (
        <RunEmptyState beforeFirstRun={!context.runId} />
      ),
      team: (
        <TeamDetails context={context} state={teamState} annotation={team.annotation} onChange={onChange} />
      ),
      tasks: (
        <TeamTaskList
          key={generation?.id ?? plan?.version}
          tasks={model.tasks}
          board={board}
          plan={plan}
          team={generation}
          preview={preview}
          taskFocus={teamState.taskFocus}
          onOwnerSelect={context.onOwnerSelect}
        />
      ),
      messages: (
        <TeamMessages key={generation?.id} team={generation} board={board} preview={preview} />
      ),
    };
    return (
      <CardFrame
        id="studio-card"
        teamView
        tabs={teamTabs}
        activeTab={currentTab}
        collapsed={collapsed}
        panelRef={panelRef}
        onTab={(tab) => onChange({ tab })}
        onCollapse={onCollapse}
        renderPanels={() => teamPanels}
      />
    );
  }

  // An inline graph has no execution frame yet; both properties and run show its raw data.
  const renderOverview = (withHint: boolean) => (
    <section className="overview-details stack">
      {withHint && <p>尚无执行帧</p>}
      <pre>{JSON.stringify(edge===undefined?inlineGraph!.nodes.find(n=>n.id===selected):inlineGraph!.edges[edge],null,2)}</pre>
    </section>
  );

  return (
    <CardFrame
      id="studio-card"
      tabs={tabs}
      activeTab={activeTab}
      collapsed={collapsed}
      panelRef={panelRef}
      onTab={onTab}
      onCollapse={onCollapse}
      renderPanels={(folded, onToggle) => ({
        nodes: (
          <NodesTab
            types={types}
            state={state}
            actions={actions}
            folded={folded}
            onToggle={onToggle}
            snapshot={snapshot}
            locked={locked}
          />
        ),
        properties: inlineGraph ? (
          renderOverview(true)
        ) : (
          <PropertiesTab
            projectId={projectId}
            catalog={catalog}
            types={types}
            state={state}
            actions={actions}
            onEnter={onEnter}
            readonly={locked || snapshot || mode === 'run'}
            runNode={runNode as never}
            frame={frame}
            selected={selected}
            mode={mode}
          />
        ),
        run: inlineGraph ? (
          renderOverview(false)
        ) : (
          <>
            {snapshot && view && frame ? (
              <RunInspector
                projectId={projectId}
                runId={view.id}
                view={view}
                nodes={types}
                frame={frame}
                selected={selected}
                edge={edge}
                refreshKey={refreshKey}
                live={false}
                online={false}
                overlay={selectedOverlay}
                mode="snapshot"
                active={!collapsed && activeTab === 'run'}
                onEdgeClose={() => onSelect(undefined)}
              />
            ) : mode === 'run' && view && frame ? (
              <RunInspector
                projectId={projectId}
                runId={view.id}
                view={view}
                nodes={types}
                frame={frame}
                selected={selected}
                edge={edge}
                refreshKey={refreshKey}
                live={live}
                online={online}
                overlay={selectedOverlay}
                fragments={fragments}
                mode="run"
                active={!collapsed && activeTab === 'run'}
                onEdgeClose={() => onSelect(undefined)}
              />
            ) : hasLast && lastView ? (
              <RunInspector
                projectId={projectId}
                runId={lastView.id}
                view={lastView}
                nodes={types}
                frame={lastSelectedFrame ?? lastView.graph}
                selected={selected}
                refreshKey={lastView.version}
                live={false}
                online={false}
                overlay={lastSelectedOverlay}
                mode="last"
                active={!collapsed && activeTab === 'run'}
                onEdgeClose={() => onSelect(undefined)}
              />
            ) : (
              <RunEmptyState beforeFirstRun={mode === 'edit'} />
            )}
          </>
        ),
        ...(snapshot
          ? {}
          : {
              git: (
                <GitChanges
                  projectId={projectId}
                  active={!collapsed && activeTab === 'git'}
                  refreshKey={gitRefreshKey}
                />
              ),
            }),
      })}
    />
  );
}
