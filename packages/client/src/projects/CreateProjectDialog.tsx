import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { ModelResource, ProjectInfo, ProjectTemplateSummary, Resource } from '@weave/contracts';
import {
  FolderIcon,
  TriangleAlertIcon,
  UserIcon,
  WorkflowIcon,
} from 'lucide-react';
import { projects } from '../api/projects';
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
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { InlineAlert } from '@/components/patterns/inline-alert';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { desktopBridge, pickDesktopDirectory } from '../desktop/bridge';
import DirectoryDialog from './DirectoryDialog';
import { clientSessionId } from './lease';
import {
  createProjectProblem,
  describeProjectError,
  modelOptionLabel,
  prerequisiteLabel,
} from './logic';

type Props = {
  templates?: ProjectTemplateSummary[];
  templatesError?: string;
  reloadTemplates: () => void;
  models?: Resource<ModelResource>[];
  modelsError?: string;
  reloadModels: () => void;
  onClose: () => void;
  onCreated: (project: ProjectInfo) => void | Promise<void>;
};

const DEFAULT_MODEL = '__default__';

export default function CreateProjectDialog({
  templates,
  templatesError,
  reloadTemplates,
  models,
  modelsError,
  reloadModels,
  onClose,
  onCreated,
}: Props) {
  const nameInput = useRef<HTMLInputElement>(null);
  const dirTrigger = useRef<HTMLButtonElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [templateId, setTemplateId] = useState<string>();
  const [modelId, setModelId] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [directoryFallback, setDirectoryFallback] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const bridge = useMemo(() => desktopBridge(), []);

  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  useEffect(() => {
    if (templateId && templates?.some((template) => template.id === templateId)) return;
    if (templateId === undefined && templates === undefined) return;
    const fallback = templates?.find((template) => template.id === 'blank')?.id ?? templates?.[0]?.id;
    if (fallback !== templateId) setTemplateId(fallback);
  }, [templates, templateId]);

  useEffect(
    () => () => {
      abort.current?.abort();
      abort.current = null;
    },
    [],
  );

  const selectedTemplate = templates?.find((template) => template.id === templateId);
  const templatesLoading = templates === undefined && !templatesError;
  const defaultModelLabel =
    models?.find((model) => model.id === 'default')?.value.id ?? '使用默认模型';
  const nameInvalid = !!problem && !name.trim();
  const pathInvalid = !!problem && !!name.trim() && !path;

  async function chooseDirectory() {
    if (busy) return;
    setDirectoryFallback(false);
    if (!bridge) {
      setChoosing(true);
      return;
    }
    const choice = await pickDesktopDirectory('create-project', path || undefined, bridge);
    if (choice.status === 'cancelled') return;
    if (choice.status === 'selected') {
      setPath(choice.path);
      if (problem) setProblem('');
      return;
    }
    // 原生目录对话框不可用时回退现有页面内目录选择，并明确提示当前选择方式。
    setDirectoryFallback(true);
    setChoosing(true);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || templatesLoading) return;
    const invalid = createProjectProblem({ name, path });
    if (invalid) {
      setProblem(invalid);
      if (!name.trim()) nameInput.current?.focus();
      else dirTrigger.current?.focus();
      return;
    }
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setProblem('');
    try {
      const project = await projects.create(
        {
          name: name.trim(),
          path,
          ...(templateId ? { templateId } : {}),
          ...(modelId ? { defaultModelId: modelId } : {}),
          session: clientSessionId(),
        },
        controller.signal,
      );
      try {
        await onCreated(project);
      } catch (failure) {
        if (!controller.signal.aborted) setProblem(describeProjectError(failure, 'create'));
        return;
      }
      close();
    } catch (error) {
      if (!controller.signal.aborted) setProblem(describeProjectError(error, 'create'));
    } finally {
      if (abort.current === controller) {
        abort.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
        <DialogContent className="flex h-[min(88dvh,780px)] w-[min(1080px,calc(100%-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[1080px]">
          <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} noValidate>
            <DialogHeader className="flex-none gap-1.5 px-7 pt-4.5 pb-3 pr-12">
              <DialogTitle>新建工程</DialogTitle>
              <DialogDescription>
                填写名称、选择目录和模板。模板内容会复制到新工程，之后修改不会影响原模板。
              </DialogDescription>
            </DialogHeader>
            <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-auto px-7 pt-1 pb-4">
              {problem && (
                <Alert variant="destructive">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription>{problem}</AlertDescription>
                </Alert>
              )}
              <FieldGroup className="gap-3.5">
                <Field data-invalid={nameInvalid || undefined}>
                  <FieldLabel htmlFor="proj-create-name">
                    工程名称
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-medium">
                      必填
                    </Badge>
                  </FieldLabel>
                  <Input
                    ref={nameInput}
                    id="proj-create-name"
                    type="text"
                    autoComplete="off"
                    placeholder="例如：需求分析工作台"
                    value={name}
                    disabled={busy}
                    aria-invalid={nameInvalid || undefined}
                    onChange={(event) => {
                      setName(event.target.value);
                      if (problem) setProblem('');
                    }}
                  />
                </Field>

                <Field data-invalid={pathInvalid || undefined}>
                  <FieldLabel htmlFor="proj-create-dir">
                    工程目录
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-medium">
                      必填
                    </Badge>
                  </FieldLabel>
                  <InputGroup>
                    <InputGroupAddon align="inline-start">
                      <FolderIcon aria-hidden="true" />
                    </InputGroupAddon>
                    <InputGroupInput
                      id="proj-create-dir"
                      readOnly
                      value={path}
                      placeholder="尚未选择目录"
                      aria-invalid={pathInvalid || undefined}
                      aria-describedby="proj-create-dir-help"
                    />
                    <InputGroupAddon align="inline-end" className="pr-1">
                      <Button
                        ref={dirTrigger}
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        aria-describedby="proj-create-dir-label"
                        onClick={() => void chooseDirectory()}
                      >
                        选择目录
                      </Button>
                    </InputGroupAddon>
                  </InputGroup>
                  <span id="proj-create-dir-label" className="sr-only">
                    工程目录
                  </span>
                  <FieldDescription id="proj-create-dir-help">
                    工程数据保存在该目录的 .weave/ 下；请选择已存在且可写的文件夹。
                  </FieldDescription>
                </Field>

                <FieldSet className="gap-2">
                  <FieldLegend
                    id="proj-create-template-label"
                    variant="label"
                    className="mb-0 text-sm font-semibold"
                  >
                    工程模板
                  </FieldLegend>
                  {templatesLoading ? (
                    <p
                      className="flex items-center gap-2 text-xs text-muted-foreground"
                      role="status"
                    >
                      <Spinner aria-hidden="true" className="size-3.5" />
                      正在读取工程模板…
                    </p>
                  ) : templatesError ? (
                    <InlineAlert
                      action={{ label: '重试', onClick: reloadTemplates }}
                    >
                      无法读取工程模板：{templatesError}
                    </InlineAlert>
                  ) : !templates?.length ? (
                    <p className="text-xs text-muted-foreground">
                      当前没有可用模板，将创建一个不含预置工作流的空白工程。
                    </p>
                  ) : (
                    <RadioGroup
                      name="proj-template"
                      aria-labelledby="proj-create-template-label"
                      value={templateId ?? ''}
                      onValueChange={(value) => {
                        setTemplateId(String(value));
                        if (problem) setProblem('');
                      }}
                      disabled={busy}
                      className="grid auto-rows-fr grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] gap-3"
                    >
                      {templates.map((template) => (
                        <FieldLabel
                          key={template.id}
                          htmlFor={`proj-template-${template.id}`}
                          className="h-full"
                        >
                          <Field orientation="horizontal" className="h-full items-start gap-2.5">
                            <RadioGroupItem
                              value={template.id}
                              id={`proj-template-${template.id}`}
                              disabled={busy}
                              className="mt-0.5"
                            />
                            <FieldContent className="min-w-0 gap-1 self-stretch">
                              <FieldTitle>{template.name}</FieldTitle>
                              <FieldDescription>{template.description}</FieldDescription>
                              <span className="mt-auto pt-1 text-xs leading-normal text-muted-foreground">
                                {template.workflows.length} 个工作流 · {template.agents.length} 个角色
                              </span>
                            </FieldContent>
                          </Field>
                        </FieldLabel>
                      ))}
                    </RadioGroup>
                  )}
                  {selectedTemplate && (
                    <div
                      className="min-w-0 rounded-lg border bg-muted/40 px-3 py-2.5"
                      aria-live="polite"
                    >
                      <TemplateDetail template={selectedTemplate} />
                    </div>
                  )}
                  {!templatesLoading && !templatesError && !templates?.length && (
                    <p className="rounded-lg border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
                      空白工程创建后会有一个空白工作流，可直接在画布上添加节点。
                    </p>
                  )}
                </FieldSet>

                <Field>
                  <FieldLabel htmlFor="proj-create-model">
                    默认模型
                    <span className="text-xs font-normal text-muted-foreground">可选</span>
                  </FieldLabel>
                  {models === undefined && !modelsError ? (
                    <p
                      className="flex items-center gap-2 text-xs text-muted-foreground"
                      role="status"
                    >
                      <Spinner aria-hidden="true" className="size-3.5" />
                      正在读取本机模型…
                    </p>
                  ) : modelsError ? (
                    <InlineAlert action={{ label: '重试', onClick: reloadModels }}>
                      无法读取本机模型：{modelsError}
                    </InlineAlert>
                  ) : (
                    <Select
                      value={modelId || DEFAULT_MODEL}
                      onValueChange={(value) => {
                        setModelId(value === DEFAULT_MODEL ? '' : String(value ?? ''));
                        if (problem) setProblem('');
                      }}
                      disabled={busy}
                    >
                      <SelectTrigger id="proj-create-model" className="w-full">
                        <SelectValue>
                          {(value) => {
                            if (value === DEFAULT_MODEL || !value) return defaultModelLabel;
                            const model = models?.find((item) => item.id === value);
                            return model ? modelOptionLabel(model) : defaultModelLabel;
                          }}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value={DEFAULT_MODEL}>{defaultModelLabel}</SelectItem>
                          {(models ?? [])
                            .filter((model) => model.id !== 'default')
                            .map((model) => (
                              <SelectItem key={model.id} value={model.id}>
                                {modelOptionLabel(model)}
                              </SelectItem>
                            ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  )}
                  <FieldDescription>创建时可暂不配置模型，运行前再补充检查。</FieldDescription>
                </Field>
              </FieldGroup>
            </div>
            <DialogFooter className="mx-0 mb-0 flex-none flex-row flex-wrap items-center justify-end gap-2 rounded-b-xl border-t bg-card px-7 py-3 sm:justify-end">
              <p className="mr-auto flex-1 basis-32 text-xs text-muted-foreground" role="status">
                {busy ? '正在创建工程…' : ''}
              </p>
              <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>
                取消
              </Button>
              <Button type="submit" disabled={busy || templatesLoading}>
                {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
                {busy ? '正在创建…' : '创建工程'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {choosing && (
        <DirectoryDialog
          title="选择工程目录"
          description={
            (directoryFallback
              ? '系统目录选择器不可用，已切换到页面内目录选择并保留已填表单。'
              : '') + '浏览本机文件夹，选择用于保存新工程的目录。取消不会产生任何记录。'
          }
          confirmLabel="选择此目录"
          confirmingLabel="正在选择目录…"
          onClose={() => {
            setChoosing(false);
            setDirectoryFallback(false);
          }}
          onSelect={(selected) => {
            setPath(selected);
            if (problem) setProblem('');
          }}
        />
      )}
    </>
  );
}

export function TemplateDetail({ template }: { template: ProjectTemplateSummary }) {
  return (
    <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-x-4 gap-y-2.5">
      <div className="min-w-0">
        <h4 className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-secondary-foreground">
          <WorkflowIcon className="size-3.5 text-primary" aria-hidden="true" /> 工作流
        </h4>
        {template.workflows.length ? (
          <ul className="flex list-none flex-col gap-0.5 p-0 text-xs leading-normal text-secondary-foreground">
            {template.workflows.map((workflow) => (
              <li
                key={workflow.id}
                className="flex min-w-0 flex-wrap justify-between gap-x-2 wrap-anywhere"
              >
                <span>{workflow.name}</span>
                <small className="flex-none text-muted-foreground">
                  {workflow.nodes} 个节点
                </small>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">无预置工作流</p>
        )}
      </div>
      <div className="min-w-0">
        <h4 className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-secondary-foreground">
          <UserIcon className="size-3.5 text-primary" aria-hidden="true" /> 角色
        </h4>
        {template.agents.length ? (
          <ul className="flex list-none flex-col gap-0.5 p-0 text-xs leading-normal text-secondary-foreground">
            {template.agents.map((agent) => (
              <li key={agent.id} className="wrap-anywhere">
                <span>{agent.name}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">无预置角色</p>
        )}
      </div>
      <div className="min-w-0">
        <h4 className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-secondary-foreground">
          <TriangleAlertIcon className="size-3.5 text-primary" aria-hidden="true" /> 运行前提
        </h4>
        {template.prerequisites.length ? (
          <ul className="flex list-none flex-col gap-0.5 p-0 text-xs leading-normal text-secondary-foreground">
            {template.prerequisites.map((item) => (
              <li key={item} className="wrap-anywhere">
                <span>{prerequisiteLabel(item)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">无额外前提</p>
        )}
      </div>
    </div>
  );
}
