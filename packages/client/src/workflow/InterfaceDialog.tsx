import Select from '../primitives/Select';
import { useRef, useState } from 'react';
import type { Node, Edge } from '@weave/contracts';
import type { NodeCatalog } from '../api';
import { useModalDialog } from '../projects/useModalDialog';
import { ports, validateTextLinks } from './graph';

export function affectedLinks(node: Node, edges: Edge[], types: NodeCatalog) {
  const shape = ports(node, types);
  return edges.flatMap((edge, index) => {
    if (edge.kind === 'memory') return [];
    return (['from', 'to'] as const).flatMap((side) => {
      const end = edge[side];
      if (!Array.isArray(end) || end[0] !== node.id) return [];
      const available = side === 'from' ? shape.outputs : shape.inputs;
      if (Object.hasOwn(available, end[1])) return [];
      const choices = Object.keys(available).filter(
        (id) =>
          side === 'from' ||
          !edges.some(
            (e) => e.kind !== 'memory' && Array.isArray(e.to) && e.to[0] === node.id && e.to[1] === id,
          ),
      );
      return [{ side, index, choices, port: end[1] }];
    });
  });
}

export function InterfaceDialog({
  initial,
  edges,
  nodes,
  types,
  save,
  onClose,
}: {
  initial: Node;
  edges: Edge[];
  nodes: Node[];
  types: NodeCatalog;
  save: (node: Node, edges: Edge[]) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel, requestClose } = useModalDialog({ dialog, onClose });
  const [node, setNode] = useState(initial);
  const [mapping, setMapping] = useState<Record<number, string>>({});
  const [error, setError] = useState('');
  const links = affectedLinks(node, edges, types);
  function apply() {
    const next = structuredClone(edges);
    const remove = new Set<number>();
    for (const { index, side, choices } of links) {
      const target = mapping[index];
      if (!target || !choices.includes(target)) remove.add(index);
      else (next[index][side] as string[])[1] = target;
    }
    const result = next.filter((_, i) => !remove.has(i));
    try {
      if (links.some((l) => !remove.has(l.index)))
        validateTextLinks(
          {
            nodes: nodes.map((n) => (n.id === node.id ? node : n)),
            edges: result,
          },
          types,
        );
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    save(node, result);
    onClose();
  }
  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-label="确认端口变更"
      onCancel={onCancel}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2>确认端口变更</h2>
        </header>
        <div className="proj-dialog-body stack">
          {node.type === 'template' && (
            <label>
              新模板正文
              <textarea
                rows={5}
                value={String(node.config.template)}
                onChange={(e) => {
                  setNode({
                    ...node,
                    config: { ...node.config, template: e.target.value },
                  });
                  setMapping({});
                  setError('');
                }}
              />
            </label>
          )}
          <p>
            受影响的连线共 {links.length} 条。
            {links.some((l) => l.choices.length)
              ? '可改接到新端口，或确认断开。'
              : links.length
                ? '确认后将断开以下连线。'
                : ''}
          </p>
          {links.map(({ index, choices, port }) => {
            const e = edges[index];
            return (
              <label key={index}>
                {e.kind === 'feedback' ? '回边 · ' : ''}
                {[e.from, e.to].map((v) => (Array.isArray(v) ? v.join('.') : v)).join(' → ')}
                <Select
                  aria-label={'改接 ' + port}
                  value={mapping[index] ?? ''}
                  onChange={(event) => {
                    setError('');
                    setMapping({ ...mapping, [index]: event.target.value });
                  }}
                >
                  <option value="">断开连线</option>
                  {choices.map((id) => (
                    <option key={id} value={id}>
                      改接到 {id}
                    </option>
                  ))}
                </Select>
              </label>
            );
          })}
          {error && <p role="alert">{error}</p>}
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" onClick={requestClose}>
            取消
          </button>
          <button type="button" className="proj-btn primary" onClick={apply}>
            确认变更
          </button>
        </footer>
      </div>
    </dialog>
  );
}
