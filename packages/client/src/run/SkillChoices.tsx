import { useEffect, useRef, useState, type FormEvent } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import type { Graph, SkillSelection } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { resolveAgentDefinition } from '../library/agentLogic';
import {
  dialogBodyClass,
  dialogFooterClass,
  dialogHeaderClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';
import { stopShortcutPropagation } from '@/components/patterns/dialog-keyboard';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';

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
  const choicesRef = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<boolean[]>([]);
  const [invalid, setInvalid] = useState<boolean[]>([]);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const { open, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  useEffect(() => {
    if (!problem) return;
    choicesRef.current
      ?.querySelector<HTMLElement>('[role="checkbox"][aria-invalid="true"]')
      ?.focus();
  }, [problem]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const missing = choices.map((choice, i) => choice.required && !picked[i]);
    if (missing.some(Boolean)) {
      setInvalid(missing);
      setProblem('请勾选所有必选的手动技能后再运行。');
      return;
    }
    setInvalid([]);
    setProblem('');
    start(
      choices.filter((_, i) => picked[i]).map(({ nodeId, id, source }) => ({ nodeId, id, source })),
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent className={smallDialogContentClass} onKeyDown={stopShortcutPropagation}>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} noValidate>
          <DialogHeader className={dialogHeaderClass}>
            <DialogTitle>选择本次运行的手动技能</DialogTitle>
          </DialogHeader>
          <div className={dialogBodyClass}>
            {error && (
              <Alert variant="destructive">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription>
                  {error}{' '}
                  <a href={repair} onClick={onClose}>
                    打开能力库修复
                  </a>
                </AlertDescription>
              </Alert>
            )}
            {problem && (
              <Alert variant="destructive">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription>{problem}</AlertDescription>
              </Alert>
            )}
            <FieldSet className="gap-2">
              <FieldLegend variant="label" className="sr-only">
                手动技能
              </FieldLegend>
              <FieldGroup ref={choicesRef} className="gap-2">
                {choices.map(({ nodeId, role, id, source, required }, i) => (
                  <Field
                    key={i}
                    orientation="horizontal"
                    data-invalid={invalid[i] || undefined}
                  >
                    <Checkbox
                      id={`skill-choice-${i}`}
                      checked={!!picked[i]}
                      required={required}
                      aria-invalid={invalid[i] || undefined}
                      onCheckedChange={(checked) => {
                        const next = picked.slice();
                        next[i] = checked;
                        setPicked(next);
                        if (problem) {
                          setProblem('');
                          setInvalid([]);
                        }
                      }}
                    />
                    <FieldLabel htmlFor={`skill-choice-${i}`} className="font-normal">
                      {role} · {nodeId} · {source}/{id}
                      {required ? '（必选）' : ''}
                    </FieldLabel>
                  </Field>
                ))}
              </FieldGroup>
            </FieldSet>
          </div>
          <DialogFooter className={dialogFooterClass}>
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
              运行
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
