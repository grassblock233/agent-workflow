import { useLayoutEffect, useRef, useState } from 'react';
import { useNodes, useReactFlow, Controls, MiniMap, NodeToolbar, Panel, Position, useInternalNode, useStore, type XYPosition } from '@xyflow/react';
import { canvasFit } from './useCanvasGeometry';

export const canvasDefaults = {
  autoPanOnNodeFocus: false,
  elevateNodesOnSelect: false,
  zoomOnDoubleClick: false,
  deleteKeyCode: null,
  minZoom: 0.1,
  maxZoom: 2,
  fitViewOptions: canvasFit,
};

export const canvasDots = { gap: 22, size: 1.2, color: 'var(--canvas-dot)' };

export function CanvasControls({ onZoom, onFit, fit = canvasFit }: {
  onZoom?: () => void;
  onFit?: () => void;
  fit?: import('@xyflow/react').FitViewOptions;
}) {
  return (
    <>
      {onZoom && <FindNode onFocusNode={onZoom} />}
      <MiniMap
        ariaLabel="画布缩略图"
        pannable
        zoomable
        style={{ width: 138, height: 90 }}
        position="bottom-right"
        nodeColor={node => node.selected ? 'var(--accent)' : 'var(--muted-2)'}
        nodeBorderRadius={9}
      />
      <Controls
        position="bottom-left"
        orientation="vertical"
        onZoomIn={onZoom}
        onZoomOut={onZoom}
        onFitView={onFit}
        fitViewOptions={fit}
        showInteractive={false}
      />
    </>
  );
}

function FindNode({ onFocusNode }: { onFocusNode: () => void }) {
  const [query, setQuery] = useState('');
  const nodes = useNodes();
  const flow = useReactFlow();
  const term = query.trim().toLowerCase();
  const matches = term ? nodes.filter(n => !n.hidden && [n.id, n.data.name, n.data.label]
    .some(field => typeof field === 'string' && field.toLowerCase().includes(term))) : [];
  function locate(id: string) {
    onFocusNode();
    void flow.fitView({ nodes: [{ id }], maxZoom: 1.25, duration: 220 });
    setQuery('');
  }
  return (
    <Panel position="top-left" className="nodrag nopan nowheel">
      <details style={{ background: 'var(--surface)', borderRadius: 8, padding: 6, fontSize: 13 }}>
        <summary style={{ cursor: 'pointer' }}>查找画布节点</summary>
        <input type="search" aria-label="按名称、类型或 ID 查找" placeholder="名称、类型或 ID"
          value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && matches.length) locate(matches[0].id);
            if (e.key === 'Escape') setQuery('');
          }} />
        <div style={{ maxHeight: '25vh', overflow: 'auto', maxWidth: 230 }}>
          {term && !matches.length && <p role="status">当前画布无匹配节点</p>}
          {matches.map(n => <button key={n.id} type="button" className="proj-btn"
            style={{ display: 'block', width: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
            onClick={() => locate(n.id)}>{String(n.data.name ?? n.id)} · {n.id}</button>)}
        </div>
      </details>
    </Panel>
  );
}

export function DisconnectButton({ index, anchor, disconnect }: {
  index: string | number;
  anchor?: XYPosition;
  disconnect: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const transform = useStore(s => s.transform);
  const width = useStore(s => s.width);
  const height = useStore(s => s.height);
  useLayoutEffect(() => {
    const panel = ref.current;
    const canvas = panel?.closest('.react-flow');
    if (!panel || !canvas || !width || !height) return;
    const bounds = canvas.getBoundingClientRect();
    const path = canvas.querySelector<SVGPathElement>(`.react-flow__edge[data-id="${CSS.escape(String(index))}"] .react-flow__edge-path`);
    const matrix = path?.getScreenCTM();
    if (!path || !matrix) return;
    const length = path.getTotalLength();
    const middle = path.getPointAtLength(length / 2).matrixTransform(matrix);
    const [tx, ty, zoom] = transform;
    const x = anchor ? bounds.left + tx + anchor.x * zoom : middle.x;
    const y = anchor ? bounds.top + ty + anchor.y * zoom : middle.y;
    const w = panel.offsetWidth, h = panel.offsetHeight;
    const obstacles = Array.from((canvas.closest('.studio-canvas-area') ?? canvas).querySelectorAll(
      '.react-flow__node, .flow-edge-label, .react-flow__controls, .react-flow__minimap, .studio-card-restore',
    ), el => el.getBoundingClientRect());
    // Sample the selected curve so the button stays beside both horizontal and vertical links.
    const steps = Math.min(96, Math.ceil(length * zoom / 10));
    for (let i = 0; i <= steps; i++) {
      const point = path.getPointAtLength(length * i / (steps || 1)).matrixTransform(matrix);
      obstacles.push(new DOMRect(point.x, point.y, 1, 1));
    }
    const dx = w / 2 + 16, dy = h / 2 + 16;
    const offsets = [[0, -dy], [0, dy], [dx, 0], [-dx, 0], [dx, -dy], [-dx, -dy], [dx, dy], [-dx, dy]];
    let best = Infinity;
    for (const [ox, oy] of offsets) {
      const left = Math.max(bounds.left + 8, Math.min(x + ox - w / 2, bounds.right - w - 8));
      const top = Math.max(bounds.top + 8, Math.min(y + oy - h / 2, bounds.bottom - h - 8));
      const hits = obstacles.filter(r => left < r.right + 6 && left + w > r.left - 6 &&
        top < r.bottom + 6 && top + h > r.top - 6).length;
      if (hits >= best) continue;
      best = hits;
      panel.style.left = (left - bounds.left) + 'px';
      panel.style.top = (top - bounds.top) + 'px';
      if (!hits) break;
    }
  }, [index, anchor, transform, width, height]);
  return (
    <Panel ref={ref} position="top-left" className="edge-disconnect" style={{ margin: 0 }}>
      <button type="button" className="danger" onClick={() => disconnect()}>断开</button>
    </Panel>
  );
}

export type NodeActions = {
  duplicate?: () => void;
  remove?: () => void;
};

export function NodeActionToolbar({ id, actions }: { id: string; actions: NodeActions }) {
  const internal = useInternalNode(id);
  const transform = useStore((s) => s.transform);
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  const nodeX = (internal?.internals.positionAbsolute.x ?? 0) * transform[2] + transform[0];
  const nodeY = (internal?.internals.positionAbsolute.y ?? 0) * transform[2] + transform[1];
  const nodeW = internal?.measured.width ?? 252;
  const nodeH = internal?.measured.height ?? 130;
  const toolbarPosition = nodeY < 56 && nodeY + nodeH < height - 56 ? Position.Bottom : Position.Top;
  const centerX = nodeX + nodeW / 2;
  const toolbarAlign: 'start' | 'center' | 'end' =
    centerX < 110 ? 'start' : centerX > width - 110 ? 'end' : 'center';
  return (
    <NodeToolbar
      nodeId={id}
      isVisible
      position={toolbarPosition}
      align={toolbarAlign}
      offset={8}
      className="node-toolbar"
    >
      <button
        type="button"
        title="复制节点"
        onClick={(event) => {
          event.stopPropagation();
          actions.duplicate?.();
        }}
      >
        复制
      </button>
      <button
        type="button"
        className="danger"
        title="删除节点"
        onClick={(event) => {
          event.stopPropagation();
          actions.remove?.();
        }}
      >
        删除
      </button>
    </NodeToolbar>
  );
}
