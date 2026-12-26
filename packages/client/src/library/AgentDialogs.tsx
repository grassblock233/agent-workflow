import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { TriangleAlertIcon, WorkflowIcon } from 'lucide-react';
import type { LibraryAgent, LibraryReference } from '../api/library';
import { libraryApi } from '../api/library';
import {
  alertDialogHeaderClass,
  dialogBodyClass,
  dialogFooterClass,
  dialogHeaderClass,
  dialogStatusClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';
import { stopShortcutPropagation } from '@/components/patterns/dialog-keyboard';
import { InlineAlert } from '@/components/patterns/inline-alert';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import {
  Alert,
  AlertDescription,
} from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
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
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Item, ItemContent, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { describeProjectError, errorCode } from '../projects/logic';
import { agentScopeLabel, referenceLabel } from './logic';

type ImportSource = Pick<LibraryAgent, 'id' | 'name' | 'scope'> & {
  scope: 'builtin' | 'global';
};

function RequiredBadge() {
  return (
    <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-medium">
      必填
    </Badge>
  );
}

function ProblemAlert({ children }: { children: ReactNode }) {
  return (
    <Alert variant="destructive">
      <TriangleAlertIcon aria-hidden="true" />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function ImportAgentDialog({
  projectId,
  source,
  onClose,
  onDone,
}: {
  /** 兼容旧调用方传入的焦点触发按钮；Base UI 自动把焦点还给打开前的元素。 */
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  source: ImportSource;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const targetInput = useRef<HTMLInputElement>(null);
  const [targetId, setTargetId] = useState(source.id);
  const [name, setName] = useState(source.name);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });
  const targetInvalid = !!problem && !targetId.trim();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!targetId.trim()) {
      setProblem('请输入目标 ID。');
      targetInput.current?.focus();
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await libraryApi.importAgent(projectId, {
        id: source.id,
        scope: source.scope,
        targetId: targetId.trim(),
        name: name.trim() || undefined,
      });
      await onDone();
      close();
    } catch (error) {
      const code = errorCode(error);
      const text = describeProjectError(error, 'library');
      setProblem(
        code === 'AGENT_EXISTS'
          ? text + ' 可修改“工程内 ID”后重试。'
          : code === 'NAME_CONFLICT'
            ? text + ' 可修改“工程内名称”后重试。'
            : text,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        initialFocus={targetInput}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} noValidate>
          <DialogHeader className={dialogHeaderClass}>
            <DialogTitle>复制角色到工程</DialogTitle>
            <DialogDescription>
              来源：{source.name} · {agentScopeLabel(source.scope)}
            </DialogDescription>
          </DialogHeader>
          <div className={dialogBodyClass}>
            {problem && !targetInvalid && <ProblemAlert>{problem}</ProblemAlert>}
            <FieldGroup className="gap-3.5">
              <Field
                data-invalid={targetInvalid || undefined}
                data-disabled={busy || undefined}
              >
                <FieldLabel htmlFor="agent-import-id">
                  工程内 ID
                  <RequiredBadge />
                </FieldLabel>
                <Input
                  ref={targetInput}
                  id="agent-import-id"
                  value={targetId}
                  disabled={busy}
                  autoComplete="off"
                  aria-invalid={targetInvalid || undefined}
                  aria-describedby={
                    targetInvalid
                      ? 'agent-import-id-help agent-import-id-error'
                      : 'agent-import-id-help'
                  }
                  onChange={(event) => {
                    setTargetId(event.target.value);
                    if (problem) setProblem('');
                  }}
                />
                {targetInvalid && (
                  <FieldError id="agent-import-id-error">{problem}</FieldError>
                )}
                <FieldDescription id="agent-import-id-help">
                  工程内角色以该 ID 被工作流引用；同 ID 会覆盖同名的全局/内置角色。
                </FieldDescription>
              </Field>
              <Field data-disabled={busy || undefined}>
                <FieldLabel htmlFor="agent-import-name">工程内名称</FieldLabel>
                <Input
                  id="agent-import-name"
                  value={name}
                  disabled={busy}
                  autoComplete="off"
                  onChange={(event) => {
                    setName(event.target.value);
                    if (problem) setProblem('');
                  }}
                />
              </Field>
            </FieldGroup>
            <p className="text-xs text-muted-foreground">
              复制使用当前定义；复制后独立修改，不影响全局/内置角色。
            </p>
          </div>
          <DialogFooter className={dialogFooterClass}>
            <p className={dialogStatusClass} role="status">
              {busy ? '正在复制角色…' : ''}
            </p>
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
              {busy ? '正在复制…' : '复制到工程'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function PublishAgentDialog({
  projectId,
  agent,
  onClose,
  onDone,
}: {
  /** 兼容旧调用方传入的焦点触发按钮；Base UI 自动把焦点还给打开前的元素。 */
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  agent: LibraryAgent;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const globalInput = useRef<HTMLInputElement>(null);
  const [globalId, setGlobalId] = useState(agent.id);
  const [name, setName] = useState(agent.name);
  const [overwriteVersion, setOverwriteVersion] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });
  const globalInvalid = !!problem && !globalId.trim();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!globalId.trim()) {
      setProblem('请输入全局 ID。');
      globalInput.current?.focus();
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await libraryApi.publishAgent(projectId, {
        agentId: agent.id,
        globalId: globalId.trim(),
        name: name.trim() || undefined,
        ...(overwriteVersion !== undefined ? { expectedVersion: overwriteVersion } : {}),
      });
      await onDone();
      close();
    } catch (error) {
      const code = errorCode(error);
      const current = (error as { currentVersion?: number }).currentVersion;
      const text = describeProjectError(error, 'library');
      if ((code === 'GLOBAL_EXISTS' || code === 'VERSION_CONFLICT') && current != null) {
        setOverwriteVersion(current);
        setProblem(
          text + ' 当前全局定义已被修改或已存在；确认覆盖会写入当前定义，或修改全局 ID/名称另存为副本。',
        );
      } else setProblem(text);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        initialFocus={globalInput}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} noValidate>
          <DialogHeader className={dialogHeaderClass}>
            <DialogTitle>发布为全局角色</DialogTitle>
            <DialogDescription>
              工程角色 {agent.name}。发布使用当前定义；发布后其他工程可复制使用，凭据与私人上下文不会随角色发布。
            </DialogDescription>
          </DialogHeader>
          <div className={dialogBodyClass}>
            {problem && !globalInvalid && <ProblemAlert>{problem}</ProblemAlert>}
            <FieldGroup className="gap-3.5">
              <Field
                data-invalid={globalInvalid || undefined}
                data-disabled={busy || undefined}
              >
                <FieldLabel htmlFor="agent-publish-id">
                  全局 ID
                  <RequiredBadge />
                </FieldLabel>
                <Input
                  ref={globalInput}
                  id="agent-publish-id"
                  value={globalId}
                  disabled={busy}
                  autoComplete="off"
                  aria-invalid={globalInvalid || undefined}
                  onChange={(event) => {
                    setGlobalId(event.target.value);
                    setOverwriteVersion(undefined);
                    if (problem) setProblem('');
                  }}
                />
                {globalInvalid && <FieldError>{problem}</FieldError>}
              </Field>
              <Field data-disabled={busy || undefined}>
                <FieldLabel htmlFor="agent-publish-name">全局名称</FieldLabel>
                <Input
                  id="agent-publish-name"
                  value={name}
                  disabled={busy}
                  autoComplete="off"
                  onChange={(event) => {
                    setName(event.target.value);
                    if (problem) setProblem('');
                  }}
                />
              </Field>
            </FieldGroup>
            {overwriteVersion !== undefined && (
              <InlineAlert
                action={{
                  label: '改为另存副本',
                  onClick: () => {
                    setOverwriteVersion(undefined);
                    setProblem('');
                  },
                }}
              >
                将覆盖现有全局角色（当前定义已核对）。
              </InlineAlert>
            )}
          </div>
          <DialogFooter className={dialogFooterClass}>
            <p className={dialogStatusClass} role="status">
              {busy ? '正在发布角色…' : ''}
            </p>
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
              {busy ? '正在发布…' : overwriteVersion !== undefined ? '确认覆盖全局角色' : '发布到全局'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function AgentReferencesDialog({
  projectId,
  agent,
  onClose,
}: {
  /** 兼容旧调用方传入的焦点触发按钮；Base UI 自动把焦点还给打开前的元素。 */
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  agent: LibraryAgent;
  onClose: () => void;
}) {
  const [references, setReferences] = useState<LibraryReference[]>(agent.references);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const { open, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({ onClose });

  async function load() {
    setLoading(true);
    setProblem('');
    try {
      setReferences(await libraryApi.agentReferences(projectId, agent.id));
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // Fetch once per opened dialog; retry is available in the footer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, agent.id]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        showCloseButton={false}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <DialogHeader className={dialogHeaderClass}>
          <DialogTitle>引用位置</DialogTitle>
          <DialogDescription>
            {agent.name} · {agentScopeLabel(agent.scope)}
          </DialogDescription>
        </DialogHeader>
        <div className={dialogBodyClass}>
          {loading && (
            <p
              className="flex items-center gap-2 text-xs text-muted-foreground"
              role="status"
            >
              <Spinner aria-hidden="true" className="size-3.5" />
              正在读取引用位置…
            </p>
          )}
          {problem && (
            <ProblemAlert>{problem} 当前显示列表中缓存的引用信息。</ProblemAlert>
          )}
          {references.length ? (
            <ItemGroup className="gap-1">
              {references.map((reference, index) => (
                <Item key={index} size="sm" className="px-2 py-1.5">
                  <ItemMedia variant="icon" className="text-primary">
                    <WorkflowIcon aria-hidden="true" />
                  </ItemMedia>
                  <ItemContent className="min-w-0">
                    <ItemTitle className="min-w-0 font-normal wrap-anywhere">
                      {referenceLabel(reference)}
                    </ItemTitle>
                  </ItemContent>
                </Item>
              ))}
            </ItemGroup>
          ) : (
            !loading && (
              <p className="text-xs text-muted-foreground">当前没有被工作流引用。</p>
            )
          )}
        </div>
        <DialogFooter className={dialogFooterClass}>
          <Button type="button" variant="outline" onClick={requestClose}>
            关闭
          </Button>
          <Button type="button" variant="outline" disabled={loading} onClick={() => void load()}>
            {loading && <Spinner data-icon="inline-start" aria-hidden="true" />}
            重新读取
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RemoveAgentDialog({
  projectId,
  agent,
  initialReferences,
  initialMessage,
  replacements,
  onClose,
  onDone,
}: {
  /** 兼容旧调用方传入的焦点触发按钮；Base UI 自动把焦点还给打开前的元素。 */
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  agent: LibraryAgent;
  initialReferences: LibraryReference[];
  initialMessage?: string;
  replacements: LibraryAgent[];
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [references, setReferences] = useState<LibraryReference[]>(initialReferences);
  const [loading, setLoading] = useState(false);
  const [replacementId, setReplacementId] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(initialMessage ?? '');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function loadReferences() {
    setLoading(true);
    try {
      const list = await libraryApi.agentReferences(projectId, agent.id);
      setReferences(list);
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!initialReferences.length) void loadReferences();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (references.length && !replacementId) {
      setProblem('该角色仍被引用，请选择替换角色；也可以取消删除。');
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await libraryApi.removeAgent(projectId, agent.id, {
        expectedVersion: agent.version,
        ...(replacementId ? { replacementId } : {}),
      });
      await onDone();
      close();
    } catch (error) {
      const code = errorCode(error);
      const text = describeProjectError(error, 'library');
      setProblem(text);
      if (code === 'AGENT_REFERENCED') {
        try {
          const list = await libraryApi.agentReferences(projectId, agent.id);
          setReferences(list);
        } catch {
          // Keep the previously loaded reference list.
        }
      }
      if (code === 'VERSION_CONFLICT') await onDone();
    } finally {
      setBusy(false);
    }
  }

  const needsReplacement = references.length > 0;
  const replacementMissing = !!problem && needsReplacement && !replacementId;
  const replacementOptions = [
    { value: '', label: '选择替换角色…' },
    ...replacements.map((item) => ({
      value: item.id,
      label: `${item.name}（${agentScopeLabel(item.scope)} · ${item.id}）`,
    })),
  ];

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <AlertDialogContent
        initialFocus={cancel}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} noValidate>
          <AlertDialogHeader className={alertDialogHeaderClass}>
            <AlertDialogTitle>删除工程角色</AlertDialogTitle>
            <AlertDialogDescription>
              {agent.name}。只删除工程内的这份角色副本，不影响内置或全局角色。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className={dialogBodyClass}>
            {problem && <ProblemAlert>{problem}</ProblemAlert>}
            {loading && (
              <p
                className="flex items-center gap-2 text-xs text-muted-foreground"
                role="status"
              >
                <Spinner aria-hidden="true" className="size-3.5" />
                正在检查引用位置…
              </p>
            )}
            {needsReplacement ? (
              <>
                <Alert variant="warning">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription>
                    该角色仍被以下工作流节点引用。选择一个替换角色后，这些节点会改用替换角色。
                  </AlertDescription>
                </Alert>
                <ItemGroup className="gap-1">
                  {references.map((reference, index) => (
                    <Item key={index} size="sm" className="px-2 py-1.5">
                      <ItemMedia variant="icon" className="text-primary">
                        <WorkflowIcon aria-hidden="true" />
                      </ItemMedia>
                      <ItemContent className="min-w-0">
                        <ItemTitle className="min-w-0 font-normal wrap-anywhere">
                          {referenceLabel(reference)}
                        </ItemTitle>
                      </ItemContent>
                    </Item>
                  ))}
                </ItemGroup>
                <Field
                  data-invalid={replacementMissing || undefined}
                  data-disabled={busy || undefined}
                >
                  <FieldLabel htmlFor="agent-remove-replacement">
                    替换为
                    <RequiredBadge />
                  </FieldLabel>
                  {replacements.length ? (
                    <Select
                      items={replacementOptions}
                      value={replacementId}
                      disabled={busy}
                      onValueChange={(value) => {
                        setReplacementId(String(value ?? ''));
                        if (problem) setProblem('');
                      }}
                    >
                      <SelectTrigger
                        id="agent-remove-replacement"
                        className="w-full"
                        aria-invalid={replacementMissing || undefined}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {replacementOptions.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  ) : (
                    <FieldDescription>
                      没有其他可替换的角色。请先复制或创建角色，再删除该角色。
                    </FieldDescription>
                  )}
                </Field>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                该角色当前没有被工作流引用，删除不会影响现有工作流定义。
              </p>
            )}
          </div>
          <AlertDialogFooter className={dialogFooterClass}>
            <p className={dialogStatusClass} role="status">
              {busy ? '正在删除角色…' : ''}
            </p>
            <Button
              ref={cancel}
              type="button"
              variant="outline"
              disabled={busy}
              onClick={requestClose}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant="destructive"
              disabled={
                busy || loading || (needsReplacement && (!replacementId || !replacements.length))
              }
            >
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
              {needsReplacement ? '替换并删除' : '确认删除'}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
