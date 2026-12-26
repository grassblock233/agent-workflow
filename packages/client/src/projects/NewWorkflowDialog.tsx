import { useRef, useState, type FormEvent, type RefObject } from 'react';
import type { Resource, Workflow } from '@weave/contracts';
import { CheckIcon, PlusIcon, TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { simpleError, workflowNameProblem } from './logic';

const BLANK_TEMPLATE = '__blank__';

type Props = {
  mode?: 'create' | 'copy' | 'rename' | 'template';
  trigger?: RefObject<HTMLElement | null>;
  defaultName: string;
  onClose: () => void;
  templates?: Resource<Workflow>[];
  initialTemplate?: string;
  onSubmitName: (name: string, template?: Workflow) => Promise<void>;
  onSubmitError?: (error: unknown) => void;
};

export default function NewWorkflowDialog({
  mode = 'create',
  trigger,
  defaultName,
  templates = [],
  initialTemplate = '',
  onClose,
  onSubmitName,
  onSubmitError,
}: Props) {
  const { title, description, submitLabel } = {
    template: {
      title: '保存为模板',
      description:
        '将当前草稿和布局保存到「我的模板」，本机其他工程也可使用。模板包含输入正文和节点配置，请先检查敏感内容。',
      submitLabel: '保存模板',
    },
    create: {
      title: '新建工作流',
      description: '选择空白工作流或从模板创建独立副本。',
      submitLabel: '创建工作流',
    },
    copy: {
      title: '另存为副本',
      description: '将当前草稿保存为独立工作流，原工作流保持不变。',
      submitLabel: '保存副本',
    },
    rename: {
      title: '重命名工作流',
      description: '名称会更新到当前草稿，保存工作流后生效。',
      submitLabel: '确认重命名',
    },
  }[mode];
  const input = useRef<HTMLInputElement>(null);
  const [templateId, setTemplateId] = useState(initialTemplate || BLANK_TEMPLATE);
  const selected = templates.find((row) => row.id === templateId);
  const [name, setName] = useState(defaultName);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const invalid = workflowNameProblem(name);
    if (invalid) {
      setProblem(mode === 'template' ? '请输入模板名称。' : invalid);
      input.current?.focus();
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      if (templateId !== BLANK_TEMPLATE && !selected) throw Error('模板已不可用，请重新选择。');
      await onSubmitName(name.trim(), selected?.value);
      close();
    } catch (error) {
      if (onSubmitError) onSubmitError(error);
      else setProblem(simpleError(error, title + '失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        showCloseButton={false}
        initialFocus={input}
        finalFocus={trigger}
        className="w-[min(460px,calc(100%-2rem))] max-w-[calc(100%-2rem)] gap-0 p-0 sm:max-w-[460px]"
      >
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} noValidate>
          <DialogHeader className="flex-none gap-1.5 px-6 pt-4.5 pb-3">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-auto px-6 pt-1 pb-4">
            {problem && (
              <Alert variant="destructive">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription>{problem}</AlertDescription>
              </Alert>
            )}
            <FieldGroup className="gap-3.5">
              {mode === 'create' && (
                <Field>
                  <FieldLabel htmlFor="workflow-template">工作流模板</FieldLabel>
                  <Select
                    value={templateId}
                    onValueChange={(value) => {
                      setTemplateId(value === null ? BLANK_TEMPLATE : String(value));
                      if (problem) setProblem('');
                    }}
                    disabled={busy}
                  >
                    <SelectTrigger id="workflow-template" className="w-full">
                      <SelectValue>
                        {(value) => {
                          if (!value || value === BLANK_TEMPLATE) return '空白工作流';
                          return (
                            templates.find((row) => row.id === value)?.value.name ?? '空白工作流'
                          );
                        }}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value={BLANK_TEMPLATE}>空白工作流</SelectItem>
                      </SelectGroup>
                      {[true, false].map((builtIn) => {
                        const rows = templates.filter((row) => !!row.value.builtIn === builtIn);
                        return (
                          rows.length > 0 && (
                            <SelectGroup key={String(builtIn)}>
                              <SelectLabel>{builtIn ? '内置模板' : '我的模板'}</SelectLabel>
                              {rows.map((row) => (
                                <SelectItem key={row.id} value={row.id}>
                                  {row.value.name}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          )
                        );
                      })}
                    </SelectContent>
                  </Select>
                  {selected && (
                    <FieldDescription>
                      {selected.value.graph.nodes.map((n) => n.label || n.id).join(' · ')}
                    </FieldDescription>
                  )}
                </Field>
              )}
              <Field data-invalid={problem ? true : undefined}>
                <FieldLabel htmlFor="proj-new-workflow-name">
                  {mode === 'template' ? '模板名称' : '工作流名称'}
                  <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-medium">
                    必填
                  </Badge>
                </FieldLabel>
                <Input
                  ref={input}
                  id="proj-new-workflow-name"
                  type="text"
                  autoComplete="off"
                  value={name}
                  disabled={busy}
                  aria-invalid={problem ? true : undefined}
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => {
                    setName(event.target.value);
                    if (problem) setProblem('');
                  }}
                />
              </Field>
            </FieldGroup>
          </div>
          <DialogFooter className="mx-0 mb-0 flex-none flex-row flex-wrap items-center justify-end gap-2 rounded-b-xl border-t bg-card px-6 py-3 sm:justify-end">
            <p className="mr-auto flex-1 basis-24 text-xs text-muted-foreground" role="status">
              {busy ? '正在处理…' : ''}
            </p>
            <Button
              type="button"
              variant="outline"
              aria-disabled={busy || undefined}
              onClick={requestClose}
            >
              取消
            </Button>
            <Button type="submit" disabled={busy} aria-disabled={busy || undefined}>
              {busy ? (
                <Spinner data-icon="inline-start" aria-hidden="true" />
              ) : mode === 'create' ? (
                <PlusIcon data-icon="inline-start" aria-hidden="true" />
              ) : (
                <CheckIcon data-icon="inline-start" aria-hidden="true" />
              )}
              {busy ? '正在处理…' : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
