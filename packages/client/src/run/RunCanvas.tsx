import type { PublicFrame } from '@weave/core/public';
import type { NodeCatalog } from '../api/index';
import { status } from '../api/index';
import { layerPath } from '../shared/frames';
import Canvas, { layerLayout } from '../workflow/Canvas';
import { frameTrail, shortRunId } from './runLogic';
import RunInspector, { type RunRerunTarget } from './RunInspector';
import type { RunSnapshot } from './types';

const EMPTY_CATALOG: NodeCatalog = { nodes: [], operators: [], tools: [] };

export default function RunCanvas({
  projectId,
  runId,
  view,
  nodes,
  frames,
  frame,
  selected,
  edge,
  refreshKey,
  live,
  online,
  onFrame,
  onSelect,
  onEdge,
  onRerun,
  onNotice,
}: {
  projectId: string;
  runId: string;
  view: RunSnapshot;
  nodes?: NodeCatalog;
  frames: PublicFrame[];
  frame: PublicFrame;
  selected?: string;
  edge?: number;
  refreshKey: number;
  live: boolean;
  online: boolean;
  onFrame: (frameId: string) => void;
  onSelect: (node?: string) => void;
  onEdge: (index?: number) => void;
  onRerun: (target: RunRerunTarget) => void;
  onNotice?: (message: string) => void;
}) {
  const rootTitle = view.workflow.name || '根图';
  const trail = frameTrail(view.graph, frame.id, rootTitle, nodes) ?? [
    { frameId: frame.id, title: rootTitle },
  ];
  const catalog = nodes ?? EMPTY_CATALOG;
  const rootId = view.graph.id;

  function enterNode(nodeId: string) {
    const slot = frame.slots.find((item) => item.node === nodeId);
    if (slot?.child) {
      onFrame(slot.child.id);
      return;
    }
    onNotice?.('该节点没有可展开的子图。');
  }

  return (
    <div className="run-tab-pane run-canvas-pane">
      <div className="run-canvas-bar">
        <nav className="run-breadcrumb" aria-label="运行子图路径">
          {trail.map((step, index) => (
            <span key={step.frameId}>
              {index > 0 && (
                <span className="run-breadcrumb-sep" aria-hidden="true">
                  ›
                </span>
              )}
              <button
                type="button"
                className={step.frameId === frame.id ? 'is-current' : undefined}
                aria-current={step.frameId === frame.id ? 'page' : undefined}
                onClick={() => {
                  if (step.frameId !== frame.id) onFrame(step.frameId);
                }}
              >
                {step.title}
              </button>
            </span>
          ))}
        </nav>
        <label className="run-frame-select">
          <span>帧</span>
          <select
            aria-label="选择子图帧"
            value={frame.id}
            onChange={(event) => onFrame(event.target.value)}
          >
            {frames.map((item, index) => (
              <option key={item.id} value={item.id}>
                {item.id === rootId ? '根图' : '子图 ' + index} · {status(item.status)} ·{' '}
                {shortRunId(item.id)}
              </option>
            ))}
          </select>
        </label>
        <small className="run-canvas-count">
          {status(frame.status)} · 节点 {frame.graph.nodes.length} · 边 {frame.graph.edges.length}
        </small>
        {frame.status === 'superseded' && (
          <small className="run-canvas-superseded">此帧已被替换，仅供查阅。</small>
        )}
      </div>
      <Canvas
        key={runId + '/' + frame.id}
        frame={frame}
        graph={frame.graph}
        memoryPools={view.memoryPools}
        types={catalog}
        selected={selected}
        onSelect={onSelect}
        onEdge={onEdge}
        edge={edge}
        onEnter={enterNode}
        layout={layerLayout(view.workflow.layout, layerPath(view.graph, frame.id) ?? [])}
      >
        <RunInspector
          projectId={projectId}
          runId={runId}
          view={view}
          nodes={nodes}
          frame={frame}
          selected={frame.graph.nodes.some((node) => node.id === selected && node.type === 'memory') ? undefined : selected}
          edge={edge}
          refreshKey={refreshKey}
          live={live}
          online={online}
          onSelect={onSelect}
          onEnter={enterNode}
          onEdgeClose={() => onEdge(undefined)}
          onRerun={onRerun}
        />
      </Canvas>
    </div>
  );
}
