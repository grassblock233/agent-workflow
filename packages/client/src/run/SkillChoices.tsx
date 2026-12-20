import { useRef, useState } from 'react';
import type { Graph, SkillSelection } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { resolveAgentDefinition } from '../library/agentLogic';
import { useModalDialog } from '../projects/useModalDialog';

export type Choice = SkillSelection & { required: boolean; role: string };
export function manualSkills(graph: Graph, types: NodeCatalog) {
  const list: Choice[] = [];
  const ancestors = new Set<Graph>();
  function visit(layer: Graph, prefix: string) {
    if (ancestors.has(layer)) return;
    ancestors.add(layer);
    for (const node of layer.nodes) {
      const nodeId = prefix + node.id;
      const child =
        node.type === 'call'
          ? types.projectWorkflows?.find((w) => w.id === node.config.workflowId)?.value.graph
          : (node.config.graph as Graph | undefined);
      if (child) visit(child, nodeId + '/');
      if (node.type !== 'agent' || node.config.mode !== 'normal') continue;
      const definition = resolveAgentDefinition(node.config, types.agents);
      for (const skill of definition?.skills ?? [])
        if (skill.mode === 'manual')
          list.push({
            nodeId,
            role: node.label || definition!.name,
            id: skill.id,
            source: skill.source,
            required: !!skill.required,
          });
    }
    ancestors.delete(layer);
  }
  visit(graph, '');
  return list;
}
export function SkillChoices({
  choices,
  error,
  busy,
  repair,
  onClose,
  start,
}: {
  choices: Choice[];
  error?: string;
  busy: boolean;
  repair: string;
  onClose: () => void;
  start: (picked: SkillSelection[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel, requestClose } = useModalDialog({ dialog, onClose });
  const [picked, setPicked] = useState<boolean[]>([]);
  return (
    <dialog
      className="proj-dialog proj-small-dialog"
      ref={dialog}
      onCancel={onCancel}
      aria-labelledby="choose-skills"
    >
      <form
        className="proj-dialog-layout"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy) return;
          start(
            choices.filter((_, i) => picked[i]).map(({ nodeId, id, source }) => ({ nodeId, id, source })),
          );
        }}
      >
        <header className="proj-dialog-head">
          <h2 id="choose-skills">选择本次运行的手动技能</h2>
        </header>
        <div className="proj-dialog-body stack">
          {error && (
            <p role="alert">
              {error}{' '}
              <a href={repair} onClick={onClose}>
                打开能力库修复
              </a>
            </p>
          )}
          {choices.map(({ nodeId, role, id, source, required }, i) => (
            <label key={i} className="choice">
              <input
                type="checkbox"
                required={required}
                checked={!!picked[i]}
                onChange={(e) => {
                  const next = picked.slice();
                  next[i] = e.target.checked;
                  setPicked(next);
                }}
              />
              {role} · {nodeId} · {source}/{id}
              {required ? '（必选）' : ''}
            </label>
          ))}
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" onClick={requestClose}>
            取消
          </button>
          <button type="submit" disabled={busy}>
            运行
          </button>
        </footer>
      </form>
    </dialog>
  );
}
