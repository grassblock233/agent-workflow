import { useRef, useState, type FormEvent, type RefObject } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import type { ProjectModule } from '@weave/contracts';
import { projects } from '../api/projects';
import { describeProjectError } from '../projects/logic';
import { blankModuleValue } from '../workflow/moduleLogic';
import {
  dialogBodyClass,
  dialogFooterClass,
  dialogHeaderClass,
  dialogStatusClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';
import { stopShortcutPropagation } from '@/components/patterns/dialog-keyboard';
import { useRequestDialog } from '@/components/patterns/request-dialog';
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
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';

function invalidModuleId(id: string) {
  return (
    id.length > 128 ||
    id === '.' ||
    id === '..' ||
    id.startsWith('.') ||
    /[\\/\0\r\n]/.test(id)
  );
}

export function ModuleMetaDialog({
  projectId,
  mode,
  source,
  initialId,
  onClose,
  onDone,
}: {
  /** 兼容旧调用方传入的焦点触发按钮；Base UI 自动把焦点还给打开前的元素。 */
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  mode: 'new' | 'copy';
  source?: ProjectModule;
  initialId?: string;
  onClose: () => void;
  onDone: (message: string) => Promise<void> | void;
}) {
  const nameInput = useRef<HTMLInputElement>(null);
  const idInput = useRef<HTMLInputElement>(null);
  const [id, setId] = useState(mode === 'copy' ? (initialId ?? '') : '');
  const [name, setName] = useState(mode === 'copy' ? (source?.name ?? '模块') + ' 副本' : '新模块');
  const [description, setDescription] = useState(mode === 'copy' ? (source?.description ?? '') : '');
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
    if (!name.trim()) {
      setProblem('请输入模块名称。');
      nameInput.current?.focus();
      return;
    }
    const trimmedId = id.trim();
    if (trimmedId && invalidModuleId(trimmedId)) {
      setProblem('模块 ID 不能包含斜杠或换行，不能以点开头，且长度不超过 128。');
      idInput.current?.focus();
      return;
    }
    if (mode === 'copy' && !source?.graph) {
      setProblem('这个模块缺少可调用的图，无法复制。');
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      let value: ProjectModule;
      if (mode === 'copy' && source) {
        value = {
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
          graph: structuredClone(source.graph),
          ...(source.layout ? { layout: structuredClone(source.layout) } : {}),
        };
      } else {
        value = blankModuleValue(name.trim(), description);
      }
      await projects.createModule(projectId, {
        value,
        ...(trimmedId ? { id: trimmedId } : {}),
      });
      await onDone(mode === 'copy' ? `已复制模块为“${value.name}”。` : `已新建模块“${value.name}”。`);
      close();
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
    } finally {
      setBusy(false);
    }
  }

  const trimmedId = id.trim();
  const nameInvalid = !!problem && !name.trim();
  const idInvalid = !!problem && !!trimmedId && invalidModuleId(trimmedId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        initialFocus={nameInput}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} noValidate>
          <DialogHeader className={dialogHeaderClass}>
            <DialogTitle>{mode === 'copy' ? '复制模块' : '新建模块'}</DialogTitle>
            <DialogDescription>
              {mode === 'copy'
                ? '基于现有模块的图创建独立的工程模块；复制后可单独编辑。'
                : '创建一个带默认入口、出口与 task 端口的空白工程模块；创建后可在模块库中编辑图。'}
            </DialogDescription>
          </DialogHeader>
          <div className={dialogBodyClass}>
            {problem && !nameInvalid && !idInvalid && (
              <Alert variant="destructive">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription>{problem}</AlertDescription>
              </Alert>
            )}
            <FieldGroup className="gap-3.5">
              <Field data-invalid={idInvalid || undefined} data-disabled={busy || undefined}>
                <FieldLabel htmlFor="module-meta-id">
                  工程内 ID
                  {mode === 'new' && (
                    <span className="text-xs font-normal text-muted-foreground">可留空自动生成</span>
                  )}
                </FieldLabel>
                <Input
                  ref={idInput}
                  id="module-meta-id"
                  value={id}
                  disabled={busy}
                  autoComplete="off"
                  placeholder="留空自动生成"
                  aria-invalid={idInvalid || undefined}
                  onChange={(event) => {
                    setId(event.target.value);
                    if (problem) setProblem('');
                  }}
                />
                {idInvalid && <FieldError>{problem}</FieldError>}
              </Field>
              <Field data-invalid={nameInvalid || undefined} data-disabled={busy || undefined}>
                <FieldLabel htmlFor="module-meta-name">
                  名称
                  <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-medium">
                    必填
                  </Badge>
                </FieldLabel>
                <Input
                  ref={nameInput}
                  id="module-meta-name"
                  value={name}
                  disabled={busy}
                  autoComplete="off"
                  aria-invalid={nameInvalid || undefined}
                  onChange={(event) => {
                    setName(event.target.value);
                    if (problem) setProblem('');
                  }}
                />
                {nameInvalid && <FieldError>{problem}</FieldError>}
              </Field>
              <Field data-disabled={busy || undefined}>
                <FieldLabel htmlFor="module-meta-description">说明</FieldLabel>
                <Input
                  id="module-meta-description"
                  value={description}
                  disabled={busy}
                  autoComplete="off"
                  placeholder="这个模块的职责与公开接口"
                  onChange={(event) => setDescription(event.target.value)}
                />
              </Field>
            </FieldGroup>
          </div>
          <DialogFooter className={dialogFooterClass}>
            <p className={dialogStatusClass} role="status">
              {busy ? '正在保存模块…' : ''}
            </p>
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
              {busy ? '正在保存…' : mode === 'copy' ? '复制模块' : '创建模块'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
