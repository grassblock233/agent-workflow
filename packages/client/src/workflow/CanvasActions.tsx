import { useLayoutEffect, useRef } from 'react';
import {
  MiniMap,
  NodeToolbar,
  Panel,
  Position,
  useInternalNode,
  useReactFlow,
  useStore,
  type XYPosition,
} from '@xyflow/react';
import { MaximizeIcon, MinusIcon, PlusIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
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

/**
 * 画布控制：保留 React Flow 的缩放/适应语义与按钮名称（放大/缩小/适应全图），
 * 外观改用 shadcn ButtonGroup + Tooltip；小地图仍由 React Flow 渲染。
 */
export function CanvasControls({ onZoom, onFit }: { onZoom?: () => void; onFit?: () => void }) {
  const flow = useReactFlow();
  const zoom = useStore((state) => state.transform[2]);
  const minZoom = useStore((state) => state.minZoom);
  const maxZoom = useStore((state) => state.maxZoom);
  return (
    <>
      <MiniMap
        ariaLabel="画布缩略图"
        pannable
        zoomable
        style={{ width: 138, height: 90 }}
        position="bottom-right"
        nodeColor={(node) => (node.selected ? 'var(--primary)' : 'var(--muted-foreground)')}
        nodeBorderRadius={9}
      />
      <Panel position="bottom-left" className="canvas-controls" role="group" aria-label="画布控制">
        <ButtonGroup
          orientation="vertical"
          className="overflow-hidden rounded-xl border border-border bg-card shadow-sm"
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="放大"
                  title="放大"
                  disabled={zoom >= maxZoom - 0.001}
                  onClick={() => {
                    onZoom?.();
                    void flow.zoomIn();
                  }}
                />
              }
            >
              <PlusIcon />
            </TooltipTrigger>
            <TooltipContent>放大</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="缩小"
                  title="缩小"
                  disabled={zoom <= minZoom + 0.001}
                  onClick={() => {
                    onZoom?.();
                    void flow.zoomOut();
                  }}
                />
              }
            >
              <MinusIcon />
            </TooltipTrigger>
            <TooltipContent>缩小</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="适应全图"
                  title="适应全图"
                  onClick={() => {
                    onFit?.();
                    void flow.fitView(canvasFit);
                  }}
                />
              }
            >
              <MaximizeIcon />
            </TooltipTrigger>
            <TooltipContent>适应全图</TooltipContent>
          </Tooltip>
        </ButtonGroup>
      </Panel>
    </>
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
      '.react-flow__node, .flow-edge-label, .react-flow__controls, .canvas-controls, .react-flow__minimap, .studio-card-restore',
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
    <Panel ref={ref} position="top-left" className="edge-disconnect">
      <Button type="button" variant="destructive" size="xs" onClick={() => disconnect()}>断开</Button>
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
      <Button
        type="button"
        variant="ghost"
        size="xs"
        title="复制节点"
        onClick={(event) => {
          event.stopPropagation();
          actions.duplicate?.();
        }}
      >
        复制
      </Button>
      <Button
        type="button"
        variant="destructive"
        size="xs"
        title="删除节点"
        onClick={(event) => {
          event.stopPropagation();
          actions.remove?.();
        }}
      >
        删除
      </Button>
    </NodeToolbar>
  );
}
