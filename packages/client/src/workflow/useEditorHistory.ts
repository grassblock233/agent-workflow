import { useRef, useState } from 'react';
import type { Workflow } from '@weave/contracts';

type Snapshot = { draft: Workflow; path: string[]; selection: string[] };

// Capture the path with each edit so undo can reopen a layer even after its parent was deleted.
export function useEditorHistory(initial: Workflow) {
  const [draft, replace] = useState(() => structuredClone(initial));
  const [path, navigate] = useState<string[]>([]);
  const [selection, select] = useState<string[]>([]);
  const past = useRef<Snapshot[]>([]);
  const future = useRef<Snapshot[]>([]);
  const snapshot = () => ({ draft, path, selection });
  function commit(next: Workflow) {
    if (JSON.stringify(next) === JSON.stringify(draft)) return;
    past.current.push(snapshot());
    if (past.current.length > 60) past.current.shift();
    future.current = [];
    replace(next);
  }
  function travel(redo: boolean) {
    const entry = (redo ? future : past).current.pop();
    if (!entry) return;
    (redo ? past : future).current.push(snapshot());
    replace(entry.draft);
    navigate(entry.path);
    select(entry.selection);
    return entry;
  }
  return {
    draft,
    commit,
    path,
    navigate,
    selection,
    select,
    travel,
    canUndo: !!past.current.length,
    canRedo: !!future.current.length,
  };
}
