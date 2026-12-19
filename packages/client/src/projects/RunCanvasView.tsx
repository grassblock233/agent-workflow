import { useMemo } from 'react';
import type { PublicFrame } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { layerPath } from '../shared/frames';
import Canvas, { layerLayout } from '../workflow/Canvas';
import CanvasBar from '../workflow/CanvasBar';
import { nodeStatuses } from '../workflow/nodeStatus';
import type { RunSnapshot } from '../run/types';

const EMPTY_CATALOG: NodeCatalog = { nodes: [], operators: [], tools: [] };

/**
 * Execution canvas used for the running workflow and read-only snapshots. It is the same
 * `Canvas` component as the editor; the editor instance stays mounted (hidden) so the draft,
 * undo history and viewport survive entering and leaving execution.
 */
export default function RunCanvasView({
  view,
  nodes,
  frames,
  frame,
  selected,
  edge,
  readonly,
  readonlyHint,
  onFrame,
  onSelect,
  onEdge,
  onEnter,
}: {
  view: RunSnapshot;
  nodes?: NodeCatalog;
  frames: readonly PublicFrame[];
  frame: PublicFrame;
  selected?: string;
  edge?: number;
  readonly: boolean;
  readonlyHint?: string;
  onFrame: (frameId: string) => void;
  onSelect: (node?: string) => void;
  onEdge: (index?: number) => void;
  onEnter: (nodeId: string) => void;
}) {
  const statusByNode = useMemo(
    () => nodeStatuses(frame, view.interactions),
    [frame, view.interactions],
  );
  const entries = useMemo(() => frames.map((item) => ({ id: item.id, frame: item })), [frames]);
  return (
    <div className={'studio-canvas-run' + (readonly ? ' is-readonly' : '')}>
      <CanvasBar
        root={view.graph}
        rootTitle={view.workflow.name || '根图'}
        frames={entries}
        frameId={frame.id}
        nodes={nodes}
        onFrame={onFrame}
        readonlyHint={readonlyHint}
      />
      <Canvas
        key={view.id + '/' + frame.id}
        frame={frame}
        graph={frame.graph}
        memoryPools={view.memoryPools}
        types={nodes ?? EMPTY_CATALOG}
        statusByNode={statusByNode}
        readOnly
        selected={selected}
        onSelect={onSelect}
        onEdge={onEdge}
        edge={edge}
        onEnter={onEnter}
        layout={layerLayout(view.workflow.layout, layerPath(view.graph, frame.id) ?? [])}
      />
    </div>
  );
}
