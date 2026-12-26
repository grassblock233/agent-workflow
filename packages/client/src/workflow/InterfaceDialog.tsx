import { useState } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import type { Node, Edge } from '@weave/contracts';
import type { NodeCatalog } from '../api';
import { ports, validateTextLinks } from './graph';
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
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

const DISCONNECT = '__disconnect__';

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
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
  });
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
    close();
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent className={smallDialogContentClass} onKeyDown={stopShortcutPropagation}>
        <DialogHeader className={dialogHeaderClass}>
          <DialogTitle>确认端口变更</DialogTitle>
        </DialogHeader>
        <div className={dialogBodyClass}>
          {node.type === 'template' && (
            <Field>
              <FieldLabel htmlFor="interface-template">新模板正文</FieldLabel>
              <Textarea
                id="interface-template"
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
            </Field>
          )}
          <p className="text-sm text-muted-foreground">
            受影响的连线共 {links.length} 条。
            {links.some((l) => l.choices.length)
              ? '可改接到新端口，或确认断开。'
              : links.length
                ? '确认后将断开以下连线。'
                : ''}
          </p>
          {links.length > 0 && (
            <FieldGroup className="gap-3">
              {links.map(({ index, choices, port }) => {
                const e = edges[index];
                const options = [
                  { value: DISCONNECT, label: '断开连线' },
                  ...choices.map((id) => ({ value: id, label: '改接到 ' + id })),
                ];
                return (
                  <Field key={index}>
                    <FieldLabel htmlFor={`interface-link-${index}`}>
                      {e.kind === 'feedback' ? '回边 · ' : ''}
                      {[e.from, e.to]
                        .map((v) => (Array.isArray(v) ? v.join('.') : v))
                        .join(' → ')}
                    </FieldLabel>
                    <Select
                      items={options}
                      value={mapping[index] || DISCONNECT}
                      onValueChange={(value) => {
                        const next = String(value ?? '');
                        setError('');
                        setMapping({ ...mapping, [index]: next === DISCONNECT ? '' : next });
                      }}
                    >
                      <SelectTrigger
                        id={`interface-link-${index}`}
                        aria-label={'改接 ' + port}
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {options.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                );
              })}
            </FieldGroup>
          )}
          {error && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter className={dialogFooterClass}>
          <Button type="button" variant="outline" onClick={requestClose}>
            取消
          </Button>
          <Button type="button" onClick={apply}>
            确认变更
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
