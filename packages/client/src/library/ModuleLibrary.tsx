import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Catalog, Ports, ProjectInfo, ProjectModule, Resource } from '@weave/contracts';
import {
  BoxesIcon,
  CircleCheckIcon,
  ClipboardListIcon,
  CopyIcon,
  EyeIcon,
  MessagesSquareIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UsersIcon,
  type LucideIcon,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Item, ItemContent, ItemGroup } from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { notifyError, notifySuccess } from '../lib/notify';
import type { NodeCatalog } from '../api/index';
import { libraryApi, type LibraryModule, type LibraryReference } from '../api/library';
import { projects } from '../api/projects';
import { describeProjectError, missingDependencyText } from '../projects/logic';
import type { ModuleSelection } from './ModuleEditor';
import { ModuleMetaDialog } from './ModuleDialogs';
import { groupByScope, moduleScopeLabel } from './logic';
import { copyModuleId, currentProjectModules, moduleGraphOf, modulePortsOf } from '../workflow/moduleLogic';

const moduleIcons: Record<string, LucideIcon> = {
  'group-chat': UsersIcon,
  'requirement-analysis': ClipboardListIcon,
  'task-execution': CircleCheckIcon,
  'review-panel': MessagesSquareIcon,
};

type ModuleCard = {
  id: string;
  name: string;
  scope: 'builtin' | 'project';
  description?: string;
  inputs: Ports;
  outputs: Ports;
  references: LibraryReference[];
  preview?: Resource<ProjectModule>;
  builtIn: boolean;
  callable: boolean;
  resource?: Resource<ProjectModule>;
};

type DialogState =
  | { kind: 'create' }
  | { kind: 'copy'; card: ModuleCard };

function portText(ports: Ports): string {
  return (
    Object.entries(ports)
      .map(([name, type]) => name + ' · ' + type)
      .join('，') || '无'
  );
}

function buildCards(
  library: LibraryModule[] | undefined,
  current: Resource<ProjectModule>[],
  types: NodeCatalog | undefined,
): ModuleCard[] {
  const latestById = new Map<string, Resource<ProjectModule>>();
  for (const row of current) {
    const existing = latestById.get(row.id);
    if (!existing || row.version > existing.version) latestById.set(row.id, row);
  }
  const cards: ModuleCard[] = [];
  const seen = new Set<string>();
  const projectCard = (id: string, entry?: LibraryModule): ModuleCard => {
    const resource = latestById.get(id);
    const value = resource?.value;
    const graph = value ? moduleGraphOf(value) : undefined;
    const shape = graph ? modulePortsOf(value) : undefined;
    return {
      id,
      name: value?.name || entry?.name || id,
      scope: 'project',
      ...(value?.description ? { description: value.description } : {}),
      inputs: shape?.inputs ?? entry?.inputs ?? {},
      outputs: shape?.outputs ?? entry?.outputs ?? {},
      references: entry?.references ?? [],
      builtIn: false,
      callable: !!graph,
      ...(resource ? { resource } : {}),
    };
  };
  const builtinCard = (entry: LibraryModule): ModuleCard => {
    const node = types?.nodes.find((item) => item.type === 'module' && item.name === entry.id);
    const resource = entry.definition
      ? { id: entry.id, version: entry.version ?? 1, value: entry.definition }
      : undefined;
    return {
      id: entry.id,
      name: entry.name || node?.title || entry.id,
      scope: 'builtin',
      resource,
      preview: resource ?? (node && {
        id: entry.id,
        version: node.version,
        value: {
          name: node.title,
          graph: {
            nodes: [{ id: entry.id, type: 'module', label: node.title, config: node.defaults ?? {} }],
            edges: [],
          },
        },
      }),
      inputs: entry.inputs ?? node?.inputs ?? {},
      outputs: entry.outputs ?? node?.outputs ?? {},
      references: entry.references ?? [],
      builtIn: true,
      callable: true,
    };
  };
  for (const entry of library ?? []) {
    const key = entry.scope + ':' + entry.id;
    if (seen.has(key)) continue;
    seen.add(key);
    cards.push(entry.scope === 'builtin' ? builtinCard(entry) : projectCard(entry.id, entry));
  }
  for (const id of latestById.keys()) {
    const key = 'project:' + id;
    if (seen.has(key)) continue;
    seen.add(key);
    cards.push(projectCard(id));
  }
  return cards.sort(
    (a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

export default function ModuleLibrary({
  project,
  catalog,
  types,
  onReloadProject,
  onEdit,
}: {
  project: ProjectInfo;
  onEdit: (selection: ModuleSelection) => void;
  catalog?: Catalog;
  types?: NodeCatalog;
  onReloadProject?: () => Promise<unknown> | unknown;
}) {
  const [modules, setModules] = useState<LibraryModule[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const notify = notifySuccess;
  const report = notifyError;
  const [deleteTarget, setDeleteTarget] = useState<ModuleCard>();
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [dialog, setDialog] = useState<DialogState>();
  const trigger = useRef<HTMLElement | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const list = await libraryApi.modules(project.id, signal);
        if (!signal?.aborted) {
          setModules(list);
          setError('');
        }
      } catch (failure) {
        if (!signal?.aborted) setError(describeProjectError(failure, 'library'));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [project.id],
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const current = useMemo(() => currentProjectModules(project), [project]);
  const cards = useMemo(() => buildCards(modules, current, types), [modules, current, types]);
  const groups = groupByScope(cards, ['builtin', 'project'], moduleScopeLabel);
  const missing = project.missing.filter((item) => item.kind === 'module');

  async function refresh() {
    try {
      await Promise.resolve(onReloadProject?.());
    } catch {
      // The list can still reload from the local service even if project metadata fails.
    }
    await load();
  }

  function beginRemove(card: ModuleCard) {
    if (!card.resource || deleteBusy) return;
    setDeleteError('');
    setDeleteTarget(card);
  }

  async function confirmRemove() {
    if (!deleteTarget?.resource || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await projects.removeModule(project.id, deleteTarget.id, deleteTarget.resource.version);
      notify(`已删除模块“${deleteTarget.name}”。`);
      setDeleteTarget(undefined);
      await refresh();
    } catch (failure) {
      // Keep the confirmation open so the error is visible and the user can retry or cancel.
      setDeleteError(describeProjectError(failure, 'library'));
    } finally {
      setDeleteBusy(false);
    }
  }

  function open(opener: HTMLButtonElement, next: DialogState) {
    trigger.current = opener;
    setDialog(next);
  }

  const existingIds = cards.map((card) => card.id);

  return (
    <div className="lib-page flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto bg-background p-5 text-foreground sm:px-8 sm:py-7">
      <div className="mx-auto flex w-full max-w-[1180px] shrink-0 flex-col gap-4">
        <header className="lib-head flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1 basis-[420px]">
            <h1 className="text-2xl font-semibold tracking-tight">模块库</h1>
            <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
              内置模块与工程专属模块。工程模块可从空白创建或复制，并编辑公开图与当前定义；内置特殊模块只读，仅能在工作流节点中配置。
            </p>
          </div>
          <div className="lib-head-actions flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setLoading(true);
                void load();
              }}
            >
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
              刷新
            </Button>
            <Button type="button" onClick={(event) => open(event.currentTarget, { kind: 'create' })}>
              <PlusIcon data-icon="inline-start" aria-hidden="true" />
              新建模块
            </Button>
          </div>
        </header>
        {missing.length > 0 && (
          <Alert variant="warning" className="lib-missing">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertTitle role="heading" aria-level={2}>
              缺失模块
            </AlertTitle>
            <AlertDescription className="flex flex-col gap-2.5">
              <p>工作流引用了以下模块，但当前无法解析。可在工作流中替换模块节点，或检查模块资源来源。</p>
              <ItemGroup className="lib-missing-list flex flex-col gap-2">
                {missing.map((item) => (
                  <Item
                    key={item.kind + ':' + item.id}
                    variant="outline"
                    size="sm"
                    className="bg-background/70"
                  >
                    <ItemContent className="min-w-0 gap-0.5">
                      <strong className="wrap-anywhere text-sm font-semibold">{item.id}</strong>
                      <small className="text-xs text-muted-foreground">{missingDependencyText(item)}</small>
                    </ItemContent>
                  </Item>
                ))}
              </ItemGroup>
            </AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 wrap-anywhere">读取模块库失败：{error}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setLoading(true);
                  setError('');
                  void load();
                }}
              >
                重试
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {loading && !modules && !error && (
          <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner aria-hidden="true" />正在读取模块库…
          </div>
        )}
        {(modules || cards.length > 0) && (
          <>
            {groups.map((group) => (
              <section className="lib-section flex min-w-0 flex-col gap-4" key={group.scope}>
                <header className="lib-section-head flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <h2 className="flex items-center gap-2 text-base font-semibold">
                    {group.label}
                    <Badge variant="secondary" className="tabular-nums">
                      {group.items.length}
                    </Badge>
                  </h2>
                  {group.scope === 'project' && (
                    <small className="text-xs text-muted-foreground">工程专属模块 · 可编辑子图</small>
                  )}
                </header>
                {group.items.length ? (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(min(310px,100%),1fr))] gap-5">
                    {group.items.map((card) => {
                      const ModuleIcon = moduleIcons[card.id] ?? BoxesIcon;
                      return (
                        <Card className="lib-agent-card gap-0 p-0" key={card.scope + ':' + card.id}>
                          <CardHeader className="lib-agent-head flex flex-row items-start gap-2.5 px-5 pt-5 pb-0">
                            <ModuleIcon
                              aria-hidden="true"
                              className="mt-0.5 size-4 shrink-0 text-primary"
                            />
                            <div className="flex min-w-0 flex-1 flex-col gap-1">
                              <CardTitle className="lib-row-title flex flex-wrap items-center gap-1.5 text-sm leading-snug font-semibold">
                                <span className="min-w-0 wrap-anywhere">{card.name}</span>
                                <Badge variant="secondary">{moduleScopeLabel(card.scope)}</Badge>
                                {card.builtIn ? (
                                  <Badge variant="outline">{card.resource ? '组合模块' : '仅可配置'}</Badge>
                                ) : (
                                  <Badge variant="outline">可编辑</Badge>
                                )}
                                {!card.callable && <Badge variant="warning">不可调用</Badge>}
                              </CardTitle>
                              <code className="lib-code min-w-0 wrap-anywhere font-mono text-xs text-muted-foreground">
                                {card.id}
                              </code>
                            </div>
                          </CardHeader>
                          <CardContent className="flex flex-col gap-3 px-5 py-3.5">
                            {card.description && (
                              <p className="line-clamp-3 text-xs text-muted-foreground">{card.description}</p>
                            )}
                            <dl className="lib-agent-meta flex flex-col gap-1.5 text-xs">
                              <div className="flex gap-1.5">
                                <dt className="w-8 shrink-0 text-muted-foreground">输入</dt>
                                <dd className="min-w-0 wrap-anywhere">{portText(card.inputs)}</dd>
                              </div>
                              <div className="flex gap-1.5">
                                <dt className="w-8 shrink-0 text-muted-foreground">输出</dt>
                                <dd className="min-w-0 wrap-anywhere">{portText(card.outputs)}</dd>
                              </div>
                            </dl>
                            {!card.callable && !card.builtIn && (
                              <p className="text-xs text-muted-foreground">
                                {card.resource
                                  ? '这个模块缺少包含入口与出口的有效图，暂不可调用；可点击“编辑”修复图后保存当前定义。'
                                  : '缺少模块资源信息，请刷新模块库后重试。'}
                              </p>
                            )}
                          </CardContent>
                          <CardFooter className="lib-agent-actions mt-auto flex flex-wrap items-center gap-2 border-t pb-5">
                            {card.builtIn ? (
                              <>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={!card.preview || !catalog || !types}
                                  onClick={() =>
                                    onEdit({ resource: card.preview!, references: [], readOnly: true })
                                  }
                                >
                                  <EyeIcon data-icon="inline-start" aria-hidden="true" />
                                  只读预览
                                </Button>
                                {card.resource && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={(event) => open(event.currentTarget, { kind: 'copy', card })}
                                  >
                                    <CopyIcon data-icon="inline-start" aria-hidden="true" />
                                    复制到工程
                                  </Button>
                                )}
                              </>
                            ) : (
                              <>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={!card.resource || !catalog || !types}
                                  title={
                                    !card.resource ? '缺少模块资源，请刷新后重试' : '编辑模块图并保存当前定义'
                                  }
                                  onClick={() =>
                                    onEdit({ resource: card.resource!, references: card.references })
                                  }
                                >
                                  <PencilIcon data-icon="inline-start" aria-hidden="true" />
                                  编辑
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={!card.resource || !card.callable}
                                  title={!card.callable ? '缺少可调用图，无法复制' : '基于当前模块图创建独立副本'}
                                  onClick={(event) => open(event.currentTarget, { kind: 'copy', card })}
                                >
                                  <CopyIcon data-icon="inline-start" aria-hidden="true" />
                                  复制
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="destructive"
                                  disabled={!card.resource || deleteBusy}
                                  onClick={() => beginRemove(card)}
                                >
                                  <Trash2Icon data-icon="inline-start" aria-hidden="true" />
                                  删除
                                </Button>
                              </>
                            )}
                          </CardFooter>
                        </Card>
                      );
                    })}
                  </div>
                ) : (
                  <p className="lib-empty-line text-sm text-muted-foreground">
                    {group.scope === 'project' ? '工程中还没有专属模块。' : '没有内置模块。'}
                  </p>
                )}
              </section>
            ))}
            {!cards.length && (
              <Empty className="lib-empty text-foreground">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <BoxesIcon aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>模块库为空</EmptyTitle>
                  <EmptyDescription>可以新建一个空白工程模块。</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button type="button" onClick={(event) => open(event.currentTarget, { kind: 'create' })}>
                    <PlusIcon data-icon="inline-start" aria-hidden="true" />
                    新建模块
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setLoading(true);
                      void load();
                    }}
                  >
                    重试
                  </Button>
                </EmptyContent>
              </Empty>
            )}
          </>
        )}
      </div>
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(next) => {
          if (next) return;
          if (deleteBusy) return;
          setDeleteTarget(undefined);
          setDeleteError('');
        }}
        title={`删除工程模块“${deleteTarget?.name ?? ''}”？`}
        description="已有组合副本会保留，删除后无法再从模块库添加该模块。"
        confirmLabel="删除"
        destructive
        busy={deleteBusy}
        error={deleteError}
        onConfirm={() => void confirmRemove()}
      />
      {dialog?.kind === 'create' && (
        <ModuleMetaDialog
          trigger={trigger}
          projectId={project.id}
          mode="new"
          onClose={() => setDialog(undefined)}
          onDone={async (message) => {
            notify(message);
            await refresh();
          }}
        />
      )}
      {dialog?.kind === 'copy' && (
        <ModuleMetaDialog
          trigger={trigger}
          projectId={project.id}
          mode="copy"
          source={dialog.card.resource?.value}
          initialId={copyModuleId(dialog.card.id, existingIds)}
          onClose={() => setDialog(undefined)}
          onDone={async (message) => {
            notify(message);
            await refresh();
          }}
        />
      )}
    </div>
  );
}
