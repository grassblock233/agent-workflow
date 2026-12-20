import {OverviewDetails,type OverviewView} from '../workflow/WorkflowOverview';
import type { PublicFrame } from '@weave/contracts';
import { useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import type { Catalog, Kind, ProjectInfo } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import type { EditorActions, EditorState } from '../workflow/Editor';
import PromptPreview from '../library/PromptPreview';
import { resolveAgentDefinition } from '../library/agentLogic';
import { Properties, PropertyHeading } from '../workflow/Properties';
import { titleFor } from '../workflow/graph';
import { nodeRefs } from './bottomLogic';
import Icon from '../primitives/Icon';
import PanelResize from '../layout/PanelResize';
import RunInspector from '../run/RunInspector';
import type { RunSnapshot } from '../run/types';
import type { FragmentStore } from '../conversation/discussionRows';
import { lastRunStatuses, nodeStatuses } from '../workflow/nodeStatus';
import type { WorkbenchMode } from './runBinding';
import GitChanges from './GitChanges';

export type CardTab = 'nodes' | 'properties' | 'run' | 'git';

export const cardTabs: {
  id: CardTab;
  label: string;
  title: string;
  icon: 'boxes' | 'sliders' | 'play-fill' | 'git';
}[] = [
  { id: 'nodes', label: '节点', title: '节点目录', icon: 'boxes' },
  { id: 'properties', label: '属性', title: '节点属性', icon: 'sliders' },
  { id: 'run', label: '运行', title: '节点执行过程', icon: 'play-fill' },
  { id: 'git', label: 'Git', title: 'Git 变更', icon: 'git' },
];

/** Tabs available in each mode; Git is hidden while viewing a read-only snapshot. */
export function visibleCardTabs(snapshot: boolean): CardTab[] {
  return snapshot ? ['nodes', 'properties', 'run'] : ['nodes', 'properties', 'run', 'git'];
}

type Props = {
  overview?:OverviewView;
  inlineGraph?:import('@weave/contracts').Graph;
  frames?:PublicFrame[];
  onFrame?:(id:string)=>void;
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
  onEnterFrame: (nodeId: string) => void;
  onShowLastFrame: (frameId: string) => void;
  /** Viewing the last execution subframe of the current workflow: return to its current definition. */
  onShowCurrentDefinition?: () => void;
  onNotice: (message: string) => void;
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

function groupNodes(nodes: NodeCatalog['nodes'], query: string) {
  const groups = new Map<string, { index: number; title: string; type: Kind }[]>();
  for (const label of Object.values(nodeGroups)) groups.set(label, []);
  nodes.forEach((node, index) => {
    const discussion=node.type==='module'&&!!node.defaults?.kind;
    const execution=node.defaults?.sourceId==='task-execution'||(node.type==='agent'&&!!node.defaults?.mode);
    const label = execution?'编排执行':discussion?'群聊讨论':node.type==='module'?'自定义模块':nodeGroups[node.type] ?? '其他';
    const title = node.type==='condition'?'条件判断':titleFor(node);
    if (![label, title, node.name, node.type].some((value) => value.toLowerCase().includes(query))) {
      return;
    }
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push({ index, title, type: node.type });
  });
  return [...groups].filter(([, items]) => items.length > 0);
}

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
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const groups = useMemo(() => groupNodes(types?.nodes ?? [], search), [types, state?.graph, search]);
  if (snapshot)
    return (
      <div className="studio-empty">
        <Icon name="boxes" size={20} />
        <p>只读快照不显示添加节点目录；可在画布上选择节点查看属性与运行过程。</p>
      </div>
    );
  if (!types || !state || !actions) return <p className="proj-hint">节点目录尚未就绪，请稍候。</p>;
  const disabled = locked;
  return (
    <div className="stack studio-card-stack">
      <div>
        <h3>{disabled ? '节点目录（只读）' : '添加节点'}</h3>
        <label className="proj-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            aria-label="搜索节点"
            placeholder="搜索节点或分类"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      {groups.length === 0 && (
        <p className="proj-hint" role="status">
          未找到匹配的节点
        </p>
      )}
      {groups.map(([label, items]) => {
        const expanded = !!search || !folded.includes(label);
        return (
          <section key={label} className="studio-node-group">
            <h4>
              <button
                type="button"
                disabled={!!search}
                aria-expanded={expanded}
                onClick={() => onToggle(label)}
              >
                {!search && <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />}
                {label}
                <span className="studio-count">{items.length}</span>
              </button>
            </h4>
            {expanded && (
              <div className="studio-node-list">
                {items.map(({ index, title, type }) => (
                  <button
                    key={index}
                    type="button"
                    className="studio-node-item"
                    draggable={!disabled}
                    disabled={disabled}
                    onDragStart={(event) => {
                      if (disabled) {
                        event.preventDefault();
                        return;
                      }
                      event.dataTransfer.setData('application/weave', String(index));
                    }}
                    onClick={() => {
                      if (!disabled) actions.addNode(index);
                    }}
                  >
                    {title}
                    {type !== 'tool' && type !== 'module' && <small>{type}</small>}
                  </button>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function PropertiesTab({
  projectId,
  catalog,
  types,
  state,
  actions,
  readonly,
  runNode,
  frame,
  selected,
  mode,
  onShowLastFrame,
  onShowCurrentDefinition,
  lastSlotFrameId,
}: {
  projectId: string;
  catalog?: Catalog;
  types?: NodeCatalog;
  state?: EditorState;
  actions?: EditorActions;
  readonly: boolean;
  runNode?: { id: string; type: string; label?: string; config: Record<string, unknown> };
  frame?: import('@weave/contracts').PublicFrame;
  selected?: string;
  mode: WorkbenchMode;
  onShowLastFrame?: (frameId: string) => void;
  onShowCurrentDefinition?: () => void;
  lastSlotFrameId?: string;
}) {
  if (!catalog || !types) return <p className="proj-hint">编辑器尚未就绪。</p>;
  if (mode === 'edit' || mode === 'starting') {
    if (!state || !actions) return <p className="proj-hint">编辑器尚未就绪。</p>;
    if (!state.node || (state.node.type === 'memory' && state.selection.length <= 1))
      return (
        <div className="studio-empty">
          <Icon name="sliders" size={20} />
          <p>在画布上选择一个节点后，这里会显示它的属性与端口。</p>
        </div>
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
      <div className="stack studio-card-stack">
        {state.selection.length > 1 ? (
          <h3>已选 {state.selection.length} 个节点</h3>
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
          <div className="row property-actions">
            <button type="button" onClick={() => actions.duplicateSelected()}>
              复制节点
            </button>
              <><button type="button" disabled={state.busy} onClick={actions.addLink}>添加连线</button>
              <button type="button" disabled={state.busy} onClick={actions.wrapSelected}>封装为组合模块</button></>
            {state.selection.length === 1 && state.node.config.kind === 'composite' && (
              <button type="button" disabled={state.busy} onClick={actions.saveInstance}>另存到模块库</button>
            )}
            <button type="button" className="danger" onClick={() => actions.removeSelected()}>
              删除节点
            </button>
          </div>
        )}
      </div>
    );
  }
  // Running / snapshot / viewing an execution frame: show the run-time public config read-only.
  if (!runNode || !frame)
    return (
      <div className="studio-empty">
        <Icon name="sliders" size={20} />
        <p>在画布上选择一个节点后，这里会显示运行时的公开配置。</p>
      </div>
    );
  if (runNode.type === 'memory' && (selected ?? '') !== '')
    return <p className="proj-hint">记忆池的访问授权可在运行过程中通过画布查看。</p>;
  const connected = Object.fromEntries(
    frame.graph.edges
      .filter((edge) => edge.kind === 'data' && edge.to[0] === runNode.id)
      .map((edge) => [edge.to[1], true]),
  );
  return (
    <div className="stack studio-card-stack">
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
        enter={() => undefined}
        change={() => undefined}
        readOnly
      />
      {onShowCurrentDefinition && (
        <button type="button" className="proj-btn" onClick={onShowCurrentDefinition}>
          <Icon name="pencil-square" size={13} /> 查看当前定义
        </button>
      )}
      {lastSlotFrameId && onShowLastFrame && (
        <button type="button" className="proj-btn" onClick={() => onShowLastFrame(lastSlotFrameId)}>
          <Icon name="diagram-3" size={13} /> 查看上次执行子图
        </button>
      )}
    </div>
  );
}

type CardFrameProps = Pick<Props,
  'collapsed' | 'panelRef' | 'onTab' | 'onCollapse' | 'types' | 'state' | 'actions' | 'locked' | 'snapshot'
> & {
  id: string;
  tabs: typeof cardTabs;
  activeTab: CardTab;
  children: React.ReactNode;
};

function CardFrame({
  id, tabs, activeTab, collapsed, panelRef, onTab, onCollapse, types, state, actions, locked, snapshot, children,
}: CardFrameProps) {
  const [folded, setFolded] = useState<string[]>([]);
  function toggleGroup(label: string) {
    setFolded((groups) =>
      groups.includes(label) ? groups.filter((group) => group !== label) : [...groups, label],
    );
  }

  return (
    <aside
      data-collapsed={collapsed}
      inert={collapsed}
      className="studio-card"
      data-tab={activeTab}
      id={id}
      aria-label={id === 'studio-card' ? '节点、属性、运行与 Git 卡片' : '模块节点与属性卡片'}
      ref={panelRef}
    >
      <PanelResize
        panel={panelRef}
        side="left"
        className="left-resize"
        label="调整卡片宽度"
        controls={id}
        widthProperty="--studio-card-width"
        minWidth={260}
        maxWidth={920}
      />
      <header className="studio-card-head">
        <div className="studio-card-tabs" role="tablist" aria-label="卡片页签">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={activeTab === item.id}
              id={id + '-tab-' + item.id}
              aria-controls={id + '-body'}
              className={activeTab === item.id ? 'is-active' : ''}
              title={item.title}
              onClick={() => onTab(item.id)}
            >
              <Icon name={item.icon} size={14} />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
        <div className="studio-card-tools">
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="收起卡片"
            title="收起卡片"
            onClick={onCollapse}
          >
            <Icon name="chevron-right" size={14} />
          </button>
        </div>
      </header>
      <div
        className="studio-card-body"
        id={id + '-body'}
        role="tabpanel"
        aria-labelledby={id + '-tab-' + activeTab}
      >
        {activeTab === 'nodes' && (
          <NodesTab
            types={types}
            state={state}
            actions={actions}
            folded={folded}
            onToggle={toggleGroup}
            snapshot={snapshot}
            locked={locked}
          />
        )}
        {children}
      </div>
    </aside>
  );
}

export function ModuleCardPanel({
  projectId, catalog, tab, ...props
}: Pick<Props, 'projectId' | 'catalog' | 'tab' | 'collapsed' | 'panelRef' | 'onTab' | 'onCollapse' |
  'types' | 'state' | 'actions' | 'locked'>) {
  return (
    <CardFrame
      {...props}
      id="module-card"
      tabs={cardTabs.filter(({ id }) => id === 'nodes' || id === 'properties')}
      activeTab={tab}
      snapshot={false}
    >
      {tab === 'properties' && (
        <PropertiesTab
          projectId={projectId}
          catalog={catalog}
          types={props.types}
          state={props.state}
          actions={props.actions}
          readonly={props.locked}
          mode="edit"
        />
      )}
    </CardFrame>
  );
}

export default function SideCard({
  overview,frames,onFrame,inlineGraph,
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
  lastView,
  refreshKey,
  live,
  online,
  fragments,
  gitRefreshKey,
  panelRef,
  onTab,
  onCollapse,
  onSelect,
  onEnterFrame,
  onShowLastFrame,
  onShowCurrentDefinition,
  onNotice,
}: Props) {
  const tabs = useMemo(() => cardTabs.filter((item) => visibleCardTabs(snapshot).includes(item.id)), [snapshot]);
  const activeTab: CardTab = tabs.some((item) => item.id === tab) ? tab : 'properties';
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
  const root = view?.graph;
  const frame = useMemo(() => {
    if (!root || !view) return undefined;
    if (!frameId) return root;
    return frames?.find(f=>f.id===frameId)??root;
  }, [root, view, frameId,frames]);
  const runNode = frame?.graph.nodes.find((node) => node.id === selected);
  const overlays = useMemo(() => {
    if (!view) return undefined;
    return nodeStatuses(frame ?? view.graph, view.interactions);
  }, [view, frame]);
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
  const lastSlot = useMemo(() => {
    if (!lastView || !selected) return undefined;
    const slot = lastView.graph.slots.find((item) => item.node === selected);
    return slot;
  }, [lastView, selected]);
  const lastChildFrame = lastSlot?.child
    ? lastSlot.child.id
    : lastView
      ? (() => {
          // Nodes inside a previous subgraph: find the deepest frame containing the selected node.
          const seen = new Set<string>();
          const visit = (frameNode: import('@weave/contracts').PublicFrame): string | undefined => {
            if (seen.has(frameNode.id)) return undefined;
            seen.add(frameNode.id);
            if (frameNode.graph.nodes.some((node) => node.id === selected)) return frameNode.id;
            for (const slot of frameNode.slots ?? []) {
              if (slot.child) {
                const found = visit(slot.child);
                if (found) return found;
              }
            }
            return undefined;
          };
          return visit(lastView.graph);
        })()
      : undefined;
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

  return (
    <CardFrame
      id="studio-card"
      tabs={tabs}
      activeTab={activeTab}
      collapsed={collapsed}
      panelRef={panelRef}
      onTab={onTab}
      onCollapse={onCollapse}
      types={types}
      state={state}
      actions={actions}
      locked={locked}
      snapshot={snapshot}
    >
        {overview && (activeTab==='properties'||activeTab==='run') && <OverviewDetails view={overview} properties={activeTab==='properties'}/>}
        {inlineGraph && (activeTab==='properties'||activeTab==='run') && (
          <section className="overview-details stack">
            <p>尚无执行帧</p>
            <pre>{JSON.stringify(edge===undefined?inlineGraph.nodes.find(n=>n.id===selected):inlineGraph.edges[edge],null,2)}</pre>
          </section>
        )}
        {!overview && !inlineGraph && activeTab === 'properties' && (
          <PropertiesTab
            projectId={projectId}
            catalog={catalog}
            types={types}
            state={state}
            actions={actions}
            readonly={locked || snapshot || mode === 'run'}
            runNode={runNode as never}
            frame={frame}
            selected={selected}
            mode={mode}
            onShowLastFrame={onShowLastFrame}
            onShowCurrentDefinition={onShowCurrentDefinition}
            lastSlotFrameId={lastChildFrame && mode === 'run' ? lastChildFrame : undefined}
          />
        )}
        {!overview && !inlineGraph && activeTab === 'run' && (
          <>
            {view && frames && frames.length>1 && <label className="run-frame-select">执行帧
              <select aria-label="选择子图帧" value={frame?.id} onChange={event=>onFrame?.(event.target.value)}>
                {frames.map((item,index)=><option key={item.id} value={item.id}>{index?'子图 '+index:'根图'} · {item.status}</option>)}
              </select></label>}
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
                onSelect={onSelect}
                onEnter={onEnterFrame}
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
                onSelect={onSelect}
                onEnter={onEnterFrame}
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
                onEdgeClose={() => onSelect(undefined)}
                onSelect={(node) => {
                  if (node) onNotice('在画布上选择节点，查看上一轮过程。');
                  else onSelect(undefined);
                }}
                onEnter={(nodeId) => {
                  const frameForLast = lastSelectedFrame ?? lastView.graph;
                  const slot = frameForLast.slots.find((item) => item.node === nodeId);
                  if (!slot || !slot.child) {
                    onNotice('该节点在上次运行中没有可展开的执行子图。');
                    return;
                  }
                  onShowLastFrame(slot.child.id);
                }}
              />
            ) : (
              <div className="studio-empty run-empty">
                <Icon name="play-fill" size={20} />
                <p>
                  {mode === 'edit'
                    ? '这个工作流还没有已确认的运行。首次启动后，这里会显示所选节点的公开发言、工具活动与提问记录。'
                    : '在画布上选择节点，查看执行过程。'}
                </p>
              </div>
            )}
          </>
        )}
        {activeTab === 'git' && !snapshot && (
          <GitChanges projectId={projectId} active={!collapsed} refreshKey={gitRefreshKey} />
        )}
    </CardFrame>
  );
}
