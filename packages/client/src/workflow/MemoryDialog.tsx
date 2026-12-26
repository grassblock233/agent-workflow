import { useRef, useState, type FormEvent } from 'react';
import { ChevronRightIcon, LibraryIcon, TriangleAlertIcon, UserIcon } from 'lucide-react';
import { cn } from 'cn';
import { memoryConfig, type MemoryConfig } from '@weave/workflow/graph';
import type { MemoryPoolView } from '@weave/contracts';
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
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { Textarea } from '@/components/ui/textarea';

type InvalidField = { name?: boolean; entries?: boolean; chars?: boolean };

export default function MemoryDialog({
  config,
  view,
  save,
  onClose,
}: {
  config: MemoryConfig;
  view?: MemoryPoolView;
  save?: (value: MemoryConfig) => void;
  onClose: () => void;
}) {
  const nameInput = useRef<HTMLInputElement>(null);
  const entriesInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(config.name);
  const [description, setDescription] = useState(config.description ?? '');
  const [maxEntries, setMaxEntries] = useState(String(config.maxEntries));
  const [maxChars, setMaxChars] = useState(String(config.maxChars));
  const [problem, setProblem] = useState('');
  const [invalid, setInvalid] = useState<InvalidField>({});
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
  });

  function clearProblem() {
    if (problem) setProblem('');
    if (invalid.name || invalid.entries || invalid.chars) setInvalid({});
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!save) return;
    const trimmedDescription = description.trim();
    try {
      const value = memoryConfig({
        name,
        ...(trimmedDescription ? { description: trimmedDescription } : {}),
        maxEntries: Number(maxEntries),
        maxChars: Number(maxChars),
      });
      setProblem('');
      setInvalid({});
      save(value);
      close();
    } catch (error) {
      const reason = (error as Error).message;
      if (reason.startsWith('DUPLICATE_MEMORY_NAME')) {
        setProblem('同一 Agent 连接的记忆池不能同名。');
        setInvalid({ name: true });
        nameInput.current?.focus();
      } else if (reason === 'INVALID_MEMORY_CAPACITY') {
        setProblem('请填写池名和有效的正整数容量。');
        setInvalid({ entries: true, chars: true });
        entriesInput.current?.focus();
      } else {
        setProblem('请填写池名和有效的正整数容量。');
        setInvalid({ name: true });
        nameInput.current?.focus();
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        showCloseButton={false}
        initialFocus={save ? nameInput : undefined}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} noValidate>
          <DialogHeader className={dialogHeaderClass}>
            <DialogTitle>{save ? '设置记忆池' : config.name}</DialogTitle>
          </DialogHeader>
          <div className={dialogBodyClass}>
            {save ? (
              <>
                <FieldGroup className="gap-3.5">
                  <Field data-invalid={invalid.name || undefined}>
                    <FieldLabel htmlFor="memory-name">名称</FieldLabel>
                    <Input
                      ref={nameInput}
                      id="memory-name"
                      name="name"
                      value={name}
                      autoComplete="off"
                      required
                      aria-invalid={invalid.name || undefined}
                      onChange={(event) => {
                        setName(event.target.value);
                        clearProblem();
                      }}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="memory-description">用途</FieldLabel>
                    <Textarea
                      id="memory-description"
                      name="description"
                      value={description}
                      onChange={(event) => setDescription(event.target.value)}
                    />
                  </Field>
                  <Field data-invalid={invalid.entries || undefined}>
                    <FieldLabel htmlFor="memory-max-entries">条数上限</FieldLabel>
                    <Input
                      ref={entriesInput}
                      id="memory-max-entries"
                      name="maxEntries"
                      type="number"
                      min={1}
                      step={1}
                      value={maxEntries}
                      required
                      aria-invalid={invalid.entries || undefined}
                      onChange={(event) => {
                        setMaxEntries(event.target.value);
                        clearProblem();
                      }}
                    />
                  </Field>
                  <Field data-invalid={invalid.chars || undefined}>
                    <FieldLabel htmlFor="memory-max-chars">字符上限</FieldLabel>
                    <Input
                      id="memory-max-chars"
                      name="maxChars"
                      type="number"
                      min={1}
                      step={1}
                      value={maxChars}
                      required
                      aria-invalid={invalid.chars || undefined}
                      onChange={(event) => {
                        setMaxChars(event.target.value);
                        clearProblem();
                      }}
                    />
                  </Field>
                </FieldGroup>
                {problem && (
                  <Alert variant="destructive">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertDescription>{problem}</AlertDescription>
                  </Alert>
                )}
              </>
            ) : (
              <MemoryContents view={view} />
            )}
          </div>
          <DialogFooter className={dialogFooterClass}>
            <Button type="button" variant="outline" onClick={requestClose}>
              {save ? '取消' : '关闭'}
            </Button>
            {save && (
              <Button type="submit">
                保存
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Usage({ label, value, max }: { label: string; value: number; max: number }) {
  const near = value >= max * 0.8;
  return (
    <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 text-xs tabular-nums text-muted-foreground">
      <span>{label}</span>
      <span>
        <strong className="text-xs font-semibold text-foreground">{value}</strong> / {max}
      </span>
      <progress
        aria-label={label}
        value={value}
        max={max}
        className={cn(
          'h-1.5 w-full appearance-none overflow-hidden rounded-full border-0 bg-border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-border [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary',
          near &&
            '[&::-moz-progress-bar]:bg-warning [&::-webkit-progress-value]:bg-warning',
        )}
      />
    </div>
  );
}

export function MemoryContents({ view }: { view?: MemoryPoolView }) {
  if (!view) {
    return (
      <Empty className="border-0 p-4">
        <EmptyDescription>该运行快照未记录此记忆池。</EmptyDescription>
      </Empty>
    );
  }
  const capacity = Math.max(view.count / view.maxEntries, view.chars / view.maxChars);
  return (
    <div className="flex min-w-0 flex-col gap-2.5 wrap-anywhere">
      {view.description && (
        <p className="m-0 text-sm text-muted-foreground wrap-anywhere">{view.description}</p>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-x-5 gap-y-3 rounded-lg bg-muted/40 p-3">
        <Usage label="条数" value={view.count} max={view.maxEntries} />
        <Usage label="字符数" value={view.chars} max={view.maxChars} />
      </div>
      {capacity >= 0.8 && (
        <small className="text-xs text-warning">
          超过容量时，将从最早写入的记忆开始逐条淘汰。
        </small>
      )}
      {view.entries.length ? (
        [...view.entries].reverse().map((entry, index) => (
          <Collapsible
            key={entry.id}
            defaultOpen={index === 0}
            className="memory-entry min-w-0 overflow-hidden rounded-lg border bg-card"
          >
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  className="group/entry h-auto w-full justify-between gap-2.5 px-3 py-2.5 text-left whitespace-normal"
                />
              }
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <UserIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <strong className="min-w-0 text-sm font-semibold wrap-anywhere">
                  {entry.writer.name}
                </strong>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <time
                  dateTime={entry.createdAt}
                  className="text-xs tabular-nums text-muted-foreground"
                >
                  {new Date(entry.createdAt).toLocaleString('zh-CN', { hour12: false })}
                </time>
                <ChevronRightIcon
                  className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded/entry:rotate-90"
                  aria-hidden="true"
                />
              </span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <Separator />
              <div className="px-3 py-2.5 text-base leading-relaxed whitespace-pre-wrap text-secondary-foreground wrap-anywhere">
                {entry.text}
              </div>
            </CollapsibleContent>
          </Collapsible>
        ))
      ) : (
        <Empty className="border-0 p-4">
          <EmptyHeader className="max-w-none gap-1.5">
            <EmptyMedia variant="icon">
              <LibraryIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>本次运行暂无记忆</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  );
}
