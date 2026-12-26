import { useState } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { loopBody } from '@weave/workflow/graph';
import type { Graph, Edge } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { binaryNode, from, to, nodeTitle, ports, textBranch, checkReplacement } from './graph';
import {
  dialogBodyClass,
  dialogFooterClass,
  dialogHeaderClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';
import { stopShortcutPropagation } from '@/components/patterns/dialog-keyboard';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

type Option = { value: string; label: string };

const kindOptions: Option[] = [
  { value: 'data', label: '数据' },
  { value: 'control', label: '控制' },
  { value: 'feedback', label: '回边' },
];

function FieldSelect({
  id,
  label,
  value,
  options,
  onChange,
  required,
}: {
  id: string;
  label: string;
  value: string;
  options: Option[];
  onChange: (value: string) => void;
  required?: boolean;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select
        items={options}
        value={value}
        required={required}
        onValueChange={(next) => onChange(next == null ? '' : String(next))}
      >
        <SelectTrigger id={id} className="w-full">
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
}

export function TextEdgeEditor({
  graph,
  types,
  edge,
  onClose,
  save,
}: {
  graph: Graph;
  types: NodeCatalog;
  edge: Edge;
  onClose: () => void;
  save: (edge: Edge) => void;
}) {
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
  });
  const [kind, kindSet] = useState(edge.kind);
  const [a, setA] = useState(from(edge)),
    [b, setB] = useState(to(edge));
  const [output, setOutput] = useState(
    textBranch(edge) ?? (edge.kind === 'data' ? edge.from[1] : ''),
  );
  const [input, setInput] = useState(Array.isArray(edge.to) ? edge.to[1] : '');
  const [limit, setLimit] = useState(String(edge.kind === 'feedback' ? (edge.limit ?? 3) : 3));
  const [error, setError] = useState('');
  const src = graph.nodes.find((n) => n.id === a),
    dst = graph.nodes.find((n) => n.id === b);
  const body =
    kind === 'feedback' && a && b
      ? loopBody(graph, {
          kind: 'feedback',
          from: a,
          to: b,
          when: output === 'yes',
          map: { [input]: output },
        })
      : new Set<string>();
  const binary = src && binaryNode(src);
  function portOptions(direction: 'inputs' | 'outputs'): Option[] {
    const n = direction === 'inputs' ? dst : src;
    if (!n) return [];
    const labels = n.config[direction];
    return Object.keys(ports(n, types)[direction]).map((id) => ({
      value: id,
      label:
        direction === 'outputs' && binary
          ? id === 'yes'
            ? '是'
            : '否'
          : (Array.isArray(labels) && labels.find((p) => p.id === id)?.label) || id,
    }));
  }
  const startOptions: Option[] = [
    { value: '', label: '选择节点' },
    ...graph.nodes
      .filter((n) => n.type !== 'end' && (kind !== 'feedback' || binaryNode(n)))
      .map((n) => ({ value: n.id, label: `${nodeTitle(n, types)} · ${n.id}` })),
  ];
  const endOptions: Option[] = [
    { value: '', label: '选择节点' },
    ...graph.nodes
      .filter((n) => n.type !== 'start' && a !== n.id)
      .map((n) => ({ value: n.id, label: `${nodeTitle(n, types)} · ${n.id}` })),
  ];
  const outputOptions: Option[] = [
    { value: '', label: '选择出口' },
    ...portOptions('outputs'),
  ];
  const inputOptions: Option[] = [{ value: '', label: '选择入口' }, ...portOptions('inputs')];
  const limitInvalid =
    kind === 'feedback' &&
    (limit.trim() === '' || !Number.isInteger(Number(limit)) || Number(limit) < 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent className={smallDialogContentClass} onKeyDown={stopShortcutPropagation}>
        <form
          className="flex min-h-0 flex-1 flex-col"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (
              !a ||
              !b ||
              ((binary || kind !== 'control') && !output) ||
              (kind !== 'control' && !input) ||
              limitInvalid
            ) {
              setError('请选择起点、终点与端口，并填写有效的自动退回次数。');
              return;
            }
            try {
              const value =
                kind === 'control'
                  ? {
                      kind,
                      from: a,
                      to: b,
                      ...(binary ? { branch: output } : {}),
                    }
                  : {
                      kind,
                      from: [a, output],
                      to: [b, input],
                      ...(kind === 'feedback' ? { limit: Number(limit) } : {}),
                    };
              const candidate = {
                ...value,
                id: crypto.randomUUID(),
              } as Graph['edges'][number];
              checkReplacement(graph, -1, candidate, types);
              save(candidate);
              close();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          <DialogHeader className={dialogHeaderClass}>
            <DialogTitle>添加连线</DialogTitle>
          </DialogHeader>
          <div className={dialogBodyClass}>
            {error && (
              <Alert variant="destructive">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <FieldSelect
              id="text-edge-kind"
              label="连线类型"
              value={kind}
              options={kindOptions}
              onChange={(value) => kindSet(value as Edge['kind'])}
            />
            <FieldSelect
              id="text-edge-from"
              label="起点"
              required
              value={a}
              options={startOptions}
              onChange={(value) => {
                setA(value);
                setOutput('');
              }}
            />
            {(binary || kind !== 'control') && (
              <FieldSelect
                id="text-edge-output"
                label={binary ? '分支' : '输出端口'}
                required
                value={output}
                options={outputOptions}
                onChange={setOutput}
              />
            )}
            <FieldSelect
              id="text-edge-to"
              label="终点"
              required
              value={b}
              options={endOptions}
              onChange={(value) => {
                setB(value);
                setInput('');
              }}
            />
            {kind !== 'control' && (
              <FieldSelect
                id="text-edge-input"
                label="输入端口"
                required
                value={input}
                options={inputOptions}
                onChange={setInput}
              />
            )}
            {kind === 'feedback' && (
              <>
                <Field data-invalid={limitInvalid || undefined}>
                  <FieldLabel htmlFor="text-edge-limit">自动退回次数</FieldLabel>
                  <Input
                    id="text-edge-limit"
                    type="number"
                    min={0}
                    step={1}
                    required
                    value={limit}
                    aria-invalid={limitInvalid || undefined}
                    onChange={(e) => setLimit(e.target.value)}
                  />
                </Field>
                {body.size > 0 && (
                  <Alert variant="warning">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertTitle>每次退回将重跑 {body.size} 个节点</AlertTitle>
                    <AlertDescription>
                      <div>
                        {[...body]
                          .map((id) => graph.nodes.find((n) => n.id === id)?.label || id)
                          .join('、')}
                      </div>
                      <div className="mt-1">
                        范围内的写入和其他外部操作可能重复执行。请将只需执行一次的操作放到退出分支。
                      </div>
                    </AlertDescription>
                  </Alert>
                )}
                <p className="text-xs text-muted-foreground">
                  请先连接另一分支作为出口。回边只能接到上游的可选或有默认值的空闲输入。设为 0
                  时每次退回前都请求许可。
                </p>
              </>
            )}
          </div>
          <DialogFooter className={dialogFooterClass}>
            <Button type="button" variant="outline" onClick={requestClose}>
              取消
            </Button>
            <Button type="submit">保存连线</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
