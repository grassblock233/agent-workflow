import { useEffect, useMemo, useState, type RefObject } from 'react';
import type { Catalog, Kind, ProjectInfo } from '@weave/core/public';
import type { NodeCatalog } from '../api/index';
import type { ContextResource } from '../api/projects';
import type { EditorActions, EditorState } from '../workflow/Editor';
import { LinkForm } from '../workflow/LinkForm';
import { Properties } from '../workflow/Properties';
import { titleFor } from '../workflow/graph';
import { canEncapsulateSelection } from '../workflow/encapsulate';
import Icon from '../primitives/Icon';
import PanelResize from '../layout/PanelResize';
import ContextPage from './ContextPage';
import { contextResources } from './contextLogic';

export type CardTab = 'nodes' | 'properties' | 'context';

export const cardTabs: {
  id: CardTab;
  label: string;
  title: string;
  icon: 'boxes' | 'sliders' | 'collection';
}[] = [
  { id: 'nodes', label: '节点', title: '添加节点与连线', icon: 'boxes' },
  { id: 'properties', label: '属性', title: '节点属性', icon: 'sliders' },
  { id: 'context', label: '上下文', title: '上下文池与共享记忆', icon: 'collection' },
];

type Props = {
  collapsed: boolean;
  tab: CardTab;
  locked: boolean;
  project: ProjectInfo;
  catalog?: Catalog;
  types?: NodeCatalog;
  contexts?: readonly ContextResource[];
  workflowId?: string;
  state?: EditorState;
  actions?: EditorActions;
  panelRef: RefObject<HTMLElement | null>;
  onTab: (tab: CardTab) => void;
  onLock: (locked: boolean) => void;
  onCollapse: () => void;
  onOpenRun: (runId: string) => void;
  onReloadProject?: () => Promise<unknown> | unknown;
};

const nodeGroups: Record<Kind, string> = {
  start: '基础',
  end: '基础',
  note: '基础',
  agent: 'Agent',
  context: '上下文池',
  tool: '工具',
  module: '模块',
  subgraph: '流程控制',
  call: '流程控制',
  condition: '流程控制',
  branch: '流程控制',
  merge: '流程控制',
  wait: '流程控制',
  loop: '流程控制',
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
    const label = nodeGroups[node.type] ?? '其他';
    const title = titleFor(node);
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
}: {
  types?: NodeCatalog;
  state?: EditorState;
  actions?: EditorActions;
}) {
  const [query, setQuery] = useState('');
  const [folded, setFolded] = useState<string[]>([]);
  const search = query.trim().toLowerCase();
  const groups = useMemo(() => groupNodes(types?.nodes ?? [], search), [types?.nodes, search]);
  if (!types || !state || !actions) return <p className="proj-hint">节点目录尚未就绪，请稍候。</p>;
  const graph = state.graph;
  return (
    <div className="stack studio-card-stack">
      <div>
        <h3>添加节点</h3>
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
      {groups.length === 0 && <p className="proj-hint" role="status">未找到匹配的节点</p>}
      {groups.map(([label, items]) => {
        const expanded = !!search || !folded.includes(label);
        return (
          <section key={label} className="studio-node-group">
            <h4>
              <button
                type="button"
                disabled={!!search}
                aria-expanded={expanded}
                onClick={() => setFolded(expanded ? [...folded, label] : folded.filter((x) => x !== label))}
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
                    draggable
                    onDragStart={(event) => event.dataTransfer.setData('application/weave', String(index))}
                    onClick={() => actions.addNode(index)}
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
      <div className="studio-card-section">
        <h4>连接端口</h4>
        <LinkForm graph={graph} types={types} add={actions.addEdge} />
      </div>
      <div className="studio-card-section">
        <h4>连线 · {graph.edges.length}</h4>
        {graph.edges.length ? (
          graph.edges.map((edge, index) => (
            <div className="connection" key={index}>
              <small>
                {edge.kind === 'data'
                  ? edge.from.join('.') + ' → ' + edge.to.join('.')
                  : edge.from + ' → ' + edge.to + ' · ' + edge.kind}
              </small>
              <button
                type="button"
                aria-label={'移除连线 ' + (index + 1)}
                onClick={() => actions.removeEdge(index)}
              >
                移除
              </button>
            </div>
          ))
        ) : (
          <p className="proj-hint">当前层还没有连线。</p>
        )}
      </div>
    </div>
  );
}

function PropertiesTab({
  catalog,
  types,
  contexts,
  state,
  actions,
}: {
  catalog?: Catalog;
  types?: NodeCatalog;
  contexts?: readonly ContextResource[];
  state?: EditorState;
  actions?: EditorActions;
}) {
  if (!catalog || !types || !state || !actions) return <p className="proj-hint">编辑器尚未就绪。</p>;
  if (!state.node)
    return (
      <div className="studio-empty">
        <Icon name="sliders" size={20} />
        <p>在画布、列表或“节点”页签中选择一个节点后，这里会显示它的属性与端口。</p>
      </div>
    );
  const connected = Object.fromEntries(
    state.graph.edges
      .filter((edge) => edge.kind === 'data' && edge.to[0] === state.node!.id)
      .map((edge) => [edge.to[1], true]),
  );
  return (
    <div className="stack studio-card-stack">
      {state.selection.length > 1 ? (
        <h3>已选 {state.selection.length} 个节点</h3>
      ) : (
        <>
          <h3>节点属性</h3>
          <Properties
            node={state.node}
            types={types}
            catalog={catalog}
            contexts={contexts}
            connected={connected}
            edges={state.graph.edges}
            enter={() => actions.enter(state.node!.id)}
            change={(value) => actions.updateNode(value)}
          />
        </>
      )}
      <div className="row">
        <button
          type="button"
          disabled={!canEncapsulateSelection(state.graph, state.selection)}
          title="选中至少一个非开始/结束节点后可封装为模块"
          onClick={() => actions.encapsulate()}
        >
          封装为模块
        </button>
        <button type="button" onClick={() => actions.duplicateSelected()}>
          复制节点
        </button>
        <button type="button" className="danger" onClick={() => actions.removeSelected()}>
          删除节点
        </button>
      </div>
    </div>
  );
}

export default function NodeCard({
  collapsed,
  tab,
  locked,
  project,
  catalog,
  types,
  contexts,
  workflowId,
  state,
  actions,
  panelRef,
  onTab,
  onLock,
  onCollapse,
  onOpenRun,
  onReloadProject,
}: Props) {
  // Mount on first visit and keep unsaved pool settings and entry text across card switches.
  const [contextOpened, setContextOpened] = useState(false);
  useEffect(() => {
    if (tab === 'context' && !collapsed) setContextOpened(true);
  }, [tab, collapsed]);
  const contextVisible = tab === 'context' && !collapsed;
  const contextList = useMemo(() => contexts ?? contextResources(project), [contexts, project]);
  const preferredPoolId =
    String(state?.node?.type) === 'context' ? String(state?.node?.config.poolId ?? '') : undefined;
  return (
    <aside
      data-collapsed={collapsed}
      inert={collapsed}
      className="studio-card"
      id="studio-card"
      aria-label="节点与上下文卡片"
      ref={panelRef}
    >
      <PanelResize
        panel={panelRef}
        side="left"
        className="left-resize"
        label="调整卡片宽度"
        controls="studio-card"
        widthProperty="--studio-card-width"
        minWidth={260}
        maxWidth={480}
      />
      <header className="studio-card-head">
        <div className="studio-card-tabs" role="tablist" aria-label="卡片页签">
          {cardTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? 'is-active' : ''}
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
            className={locked ? 'studio-icon-btn is-on' : 'studio-icon-btn'}
            aria-pressed={locked}
            aria-label={locked ? '取消锁定当前页' : '锁定当前页'}
            title={locked ? '已锁定：选择节点不会自动切换页签' : '锁定当前页'}
            onClick={() => onLock(!locked)}
          >
            <Icon name={locked ? 'lock' : 'unlock'} size={14} />
          </button>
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
        role="tabpanel"
        aria-label={cardTabs.find((item) => item.id === tab)?.title}
      >
        {tab === 'nodes' && <NodesTab types={types} state={state} actions={actions} />}
        {tab === 'properties' && (
          <PropertiesTab
            catalog={catalog}
            types={types}
            contexts={contextList}
            state={state}
            actions={actions}
          />
        )}
        {(contextVisible || contextOpened) && (
          <div hidden={tab !== 'context'}>
            <ContextPage
              projectId={project.id}
              contexts={contextList}
              workflow={state?.draft}
              workflowId={workflowId}
              catalog={catalog}
              preferredPoolId={contextVisible ? preferredPoolId : undefined}
              onReloadProject={onReloadProject}
              onOpenRun={onOpenRun}
            />
          </div>
        )}
      </div>
    </aside>
  );
}
