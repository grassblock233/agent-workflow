import { useState } from 'react';
import type { NodeChange, XYPosition } from '@xyflow/react';

export const canvasFit = { maxZoom: 1, padding: 0.08 };

export function useCanvasGeometry() {
  const [sizes, setSizes] = useState<Record<string, { width: number; height: number }>>({});

  // React Flow 依赖受控节点回传 measured 来复用端口位置，拖动时不能只更新坐标。
  function readChanges(changes: NodeChange[]) {
    const measured: typeof sizes = {};
    const positions: Record<string, XYPosition> = {};
    let dragging = false;
    for (const change of changes) {
      if (change.type === 'dimensions' && change.dimensions) measured[change.id] = change.dimensions;
      if (change.type === 'position' && change.position) {
        positions[change.id] = change.position;
        if (change.dragging) dragging = true;
      }
    }
    if (Object.keys(measured).length) setSizes(old => ({ ...old, ...measured }));
    return { positions, dragging };
  }

  return { sizes, readChanges };
}
