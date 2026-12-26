import { useState } from 'react';
import type { NodeChange, XYPosition } from '@xyflow/react';

export const canvasFit = { maxZoom: 1, padding: 0.08 };

/**
 * 窄视口下的自动适应最小缩放：整图仍以中心为锚点，但不再把节点文字缩到不可读；
 * 超出视口的节点由用户平移查看，手动“适应全图”仍使用完整的 canvasFit。
 */
export function autoFitOptions() {
  if (typeof window === 'undefined') return canvasFit;
  if (window.innerWidth < 500) return { ...canvasFit, minZoom: 0.8 };
  if (window.innerWidth < 900) return { ...canvasFit, minZoom: 0.65 };
  return canvasFit;
}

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
