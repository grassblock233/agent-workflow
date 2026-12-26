import { useRef, useState } from 'react';
import type { Catalog, ProjectInfo, Resource, Workflow } from '@weave/contracts';
import {
  BotIcon,
  ClipboardListIcon,
  CodeXmlIcon,
  CopyIcon,
  EyeIcon,
  LayoutTemplateIcon,
  NetworkIcon,
  RefreshCwIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UsersIcon,
  type LucideIcon,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import type { NodeCatalog } from '../api/index';
import { workflowTemplateApi } from '../api/library';
import { notifySuccess } from '../lib/notify';
import { simpleError } from '../projects/logic';
import ModuleEditor, { type ModuleEditorHandle } from './ModuleEditor';

type Template = Resource<Workflow>;

const templateIcons: Record<string, LucideIcon> = {
  'agent-execution': BotIcon,
  'group-chat': UsersIcon,
  'requirement-analysis': ClipboardListIcon,
  'task-execution': CodeXmlIcon,
};

export default function WorkflowTemplates({
  project, templates, catalog, types, create, refresh, error,
}: {
  project: ProjectInfo;
  templates: Template[];
  catalog: Catalog;
  types: NodeCatalog;
  create: (trigger: HTMLElement, templateId: string) => void;
  refresh: () => Promise<void>;
  error: string;
}) {
  const notify = notifySuccess;
  const editor = useRef<ModuleEditorHandle>(null);
  const [preview, setPreview] = useState<Template>();
  const [busy, setBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Template>();
  const [deleteError, setDeleteError] = useState('');

  function beginDelete(template: Template) {
    if (busy) return;
    setDeleteError('');
    setDeleteTarget(template);
  }

  async function confirmDelete() {
    if (!deleteTarget || busy) return;
    setBusy(true);
    setDeleteError('');
    try {
      await workflowTemplateApi.remove(deleteTarget);
      notify('已删除工作流模板');
      setDeleteTarget(undefined);
      await refresh().catch(() => undefined);
    } catch (failure) {
      // Keep the confirmation open so the error is visible and the user can retry or cancel.
      setDeleteError(simpleError(failure, '模板操作失败，请刷新后重试。'));
    } finally {
      setBusy(false);
    }
  }

  if (preview) return (
    <ModuleEditor templatePreview active editorRef={editor} projectId={project.id}
      selection={{ resource: preview, references: [], readOnly: true }}
      catalog={catalog} types={types} onClose={() => setPreview(undefined)} onSaved={refresh} />
  );

  return (
    <div className="lib-page flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto bg-background p-5 text-foreground sm:px-8 sm:py-7">
      <div className="mx-auto flex w-full max-w-[1180px] shrink-0 flex-col gap-4">
        <header className="lib-head flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1 basis-[420px]">
            <h1 className="text-2xl font-semibold tracking-tight">工作流模板库</h1>
            <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
              从模板创建独立工作流。编辑副本不会影响模板，删除模板也不会影响已创建的工作流。
            </p>
          </div>
          <div className="lib-head-actions flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => void refresh()}>
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
              刷新
            </Button>
          </div>
        </header>
        {error && (
          <Alert variant="destructive">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {[true, false].map(builtIn => {
          const rows = templates.filter(row => !!row.value.builtIn === builtIn);
          return (
            <section className="lib-section flex min-w-0 flex-col gap-4" key={String(builtIn)}>
              <header className="lib-section-head flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h2 className="flex items-center gap-2 text-base font-semibold">
                  {builtIn ? '内置模板' : '我的模板'}
                  <Badge variant="secondary" className="tabular-nums">{rows.length}</Badge>
                </h2>
              </header>
              {!rows.length && (
                builtIn ? (
                  <p className="lib-empty-line text-sm text-muted-foreground">
                    没有可用的内置模板。
                  </p>
                ) : (
                  <Empty className="rounded-2xl border border-dashed px-4 py-6 text-xs">
                    <EmptyHeader className="gap-1">
                      <EmptyMedia variant="icon" className="mb-0">
                        <LayoutTemplateIcon aria-hidden="true" />
                      </EmptyMedia>
                      <EmptyTitle className="text-sm font-medium">尚未保存个人模板</EmptyTitle>
                      <EmptyDescription className="text-xs">
                        在工作流编辑器里选择“保存为模板”，即可在这里复用。
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                )
              )}
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(310px,100%),1fr))] gap-5">
                {rows.map(row => {
                  const TemplateIcon = builtIn ? templateIcons[row.id] ?? NetworkIcon : NetworkIcon;
                  return (
                    <Card
                      key={row.id}
                      role="article"
                      aria-label={row.value.name}
                      className="lib-agent-card gap-0 p-0"
                    >
                      <CardHeader className="lib-agent-head flex flex-row items-start gap-2.5 px-5 pt-5 pb-0">
                        <TemplateIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <CardTitle className="lib-row-title flex flex-wrap items-center gap-1.5 text-sm leading-snug font-semibold">
                            <span className="min-w-0 wrap-anywhere">{row.value.name}</span>
                            <Badge variant="secondary">{builtIn ? '内置' : '个人'}</Badge>
                          </CardTitle>
                          <span className="text-xs text-muted-foreground">
                            {row.value.graph.nodes.length} 个节点 · {row.value.graph.edges.length} 条连线
                          </span>
                        </div>
                      </CardHeader>
                      <CardContent className="flex flex-col gap-3 px-5 py-3.5">
                        <dl className="lib-agent-meta flex flex-col gap-1.5 text-xs">
                          <div className="flex gap-1.5">
                            <dt className="w-8 shrink-0 text-muted-foreground">节点</dt>
                            <dd className="min-w-0 wrap-anywhere">
                              {row.value.graph.nodes.map(n => n.label || n.id).join(' · ') || '无'}
                            </dd>
                          </div>
                        </dl>
                      </CardContent>
                      <CardFooter className="lib-agent-actions mt-auto flex flex-wrap items-center gap-2 border-t pb-5">
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy}
                          onClick={e => create(e.currentTarget, row.id)}
                        >
                          <CopyIcon data-icon="inline-start" aria-hidden="true" />
                          使用模板
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => setPreview(row)}
                        >
                          <EyeIcon data-icon="inline-start" aria-hidden="true" />
                          只读预览
                        </Button>
                        {!builtIn && (
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            disabled={busy}
                            onClick={() => beginDelete(row)}
                          >
                            <Trash2Icon data-icon="inline-start" aria-hidden="true" />
                            删除
                          </Button>
                        )}
                      </CardFooter>
                    </Card>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(next) => {
          if (next) return;
          if (busy) return;
          setDeleteTarget(undefined);
          setDeleteError('');
        }}
        title={`删除本机模板“${deleteTarget?.value.name ?? ''}”？`}
        description="已创建的工作流将保留。"
        confirmLabel="删除"
        destructive
        busy={busy}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
