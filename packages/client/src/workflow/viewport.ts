import { useState } from 'react';
import type { Viewport } from '@xyflow/react';
import type { Layout } from './graph';

export type CanvasMemory = {
  viewport?: Viewport;
  positions?: Layout;
};

export function saveCanvasMemory(frame: string, memory: CanvasMemory) {
  try {
    sessionStorage.setItem('weave.canvas.' + frame, JSON.stringify(memory));
  } catch {
    /* Keep the active viewport usable when storage is unavailable. */
  }
}

export function useCanvasMemory(frame?: string, layers?: Map<string, CanvasMemory>, layer = '') {
  const key = 'weave.canvas.' + frame;
  const [memory] = useState<CanvasMemory>(() => {
    if (!frame) return layers?.get(layer) ?? {};
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? '{}') ?? {};
    } catch {
      return {};
    }
  });
  function remember(value: CanvasMemory) {
    Object.assign(memory, value);
    if (!frame) layers?.set(layer, memory);
    else saveCanvasMemory(frame, memory);
  }
  return { memory, remember };
}
