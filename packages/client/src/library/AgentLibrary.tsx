import { useCallback, useEffect, useRef, useState } from 'react';
import type { Catalog, ProjectInfo } from '@weave/contracts';
import {
  ArrowUpIcon,
  ClipboardCheckIcon,
  CodeXmlIcon,
  CopyIcon,
  EyeIcon,
  KanbanIcon,
  MessageSquareTextIcon,
  MicIcon,
  NetworkIcon,
  PencilIcon,
  PenToolIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TerminalIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UserIcon,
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
import { Item, ItemActions, ItemContent, ItemGroup } from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { notifyError, notifySuccess } from '../lib/notify';
import { libraryApi, type LibraryAgent, type LibraryReference } from '../api/library';
import { describeProjectError, errorCode, missingDependencyText } from '../projects/logic';
import {
  AgentReferencesDialog,
  ImportAgentDialog,
  PublishAgentDialog,
  RemoveAgentDialog,
} from './AgentDialogs';
import AgentEditor, { type AgentEditorMode } from './AgentEditor';
import { agentScopeLabel, groupByScope, referenceLabel, referenceSummary } from './logic';

const agentIcons: Record<string, LucideIcon> = {
  'analyst': MessageSquareTextIcon,
  'code-writer': CodeXmlIcon,
  'designer': PenToolIcon,
  'executor': TerminalIcon,
  'facilitator': MicIcon,
  'planner': KanbanIcon,
  'readonly-reviewer': EyeIcon,
  'requirements-reviewer': ClipboardCheckIcon,
  'reviewer': ShieldCheckIcon,
  'super-agent': SparklesIcon,
};

type Props = {
  project: ProjectInfo;
  hidden: boolean;
  onEditing: (editing: boolean) => void;
  catalog?: Catalog;
  onReloadProject: () => Promise<unknown> | unknown;
};

type ImportSource = Pick<LibraryAgent, 'id' | 'name' | 'scope'> & {
  scope: 'builtin' | 'global';
};

type DialogState =
  | { kind: 'import'; source: ImportSource }
  | { kind: 'publish'; agent: LibraryAgent }
  | { kind: 'references'; agent: LibraryAgent }
  | { kind: 'remove'; agent: LibraryAgent; references: LibraryReference[]; message?: string }
  | { kind: 'editor'; mode: AgentEditorMode; agent?: LibraryAgent };

function replacementPool(agents: LibraryAgent[], target: LibraryAgent): LibraryAgent[] {
  const seen = new Set<string>();
  const out: LibraryAgent[] = [];
  for (const agent of agents) {
    if (agent.id === target.id) continue;
    if (seen.has(agent.id)) continue;
    seen.add(agent.id);
    out.push(agent);
  }
  return out;
}

export default function AgentLibrary({ hidden, onEditing, project, catalog, onReloadProject }: Props) {
  const trigger = useRef<HTMLElement | null>(null);
  const [agents, setAgents] = useState<LibraryAgent[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const notify = notifySuccess;
  const report = notifyError;
  const [busyKey, setBusyKey] = useState('');
  const [dialog, setDialog] = useState<DialogState>();

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const list = await libraryApi.agents(project.id, signal);
        if (!signal?.aborted) {
          setAgents(list);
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

  async function refresh() {
    await load();
    try {
      await Promise.resolve(onReloadProject());
    } catch {
      // The role list is still usable; project-level checks can be retried.
    }
  }

  async function retry() {
    setLoading(true);
    setError('');
    await load();
  }

  function openImport(agent: LibraryAgent, opener: HTMLButtonElement) {
    if (agent.scope === 'project') return;
    trigger.current = opener;
    setDialog({ kind: 'import', source: { ...agent, scope: agent.scope } });
  }

  function openEditor(mode: AgentEditorMode, agent: LibraryAgent | undefined, opener: HTMLButtonElement) {
    trigger.current = opener;
    onEditing(true);
    setDialog({ kind: 'editor', mode, ...(agent ? { agent } : {}) });
  }

  async function removeAgent(agent: LibraryAgent, opener: HTMLButtonElement) {
    trigger.current = opener;
    if (agent.references.length) {
      setDialog({ kind: 'remove', agent, references: agent.references });
      return;
    }
    if (busyKey) return;
    setBusyKey('remove:' + agent.id);
    try {
      await libraryApi.removeAgent(project.id, agent.id, { expectedVersion: agent.version });
      notify('已删除工程角色“' + agent.name + '”。');
      await refresh();
    } catch (failure) {
      if (errorCode(failure) === 'AGENT_REFERENCED') {
        setDialog({
          kind: 'remove',
          agent,
          references: [],
          message: describeProjectError(failure, 'library'),
        });
      } else {
        report(describeProjectError(failure, 'library'));
      }
    } finally {
      setBusyKey('');
    }
  }

  const missing = project.missing.filter((item) => item.kind === 'agent');
  const groups = groupByScope(agents ?? [], ['builtin', 'global', 'project'], agentScopeLabel);
  const importSource = dialog?.kind === 'import' ? dialog.source : undefined;
  const removeDialog = dialog?.kind === 'remove' ? dialog : undefined;

  return (
    <>
      <div
        className="lib-page flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto bg-background p-5 text-foreground sm:px-8 sm:py-7"
        hidden={dialog?.kind === 'editor'}
      >
        <div className="mx-auto flex w-full max-w-[1180px] shrink-0 flex-col gap-4">
          <header className="lib-head flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
            <div className="min-w-0 flex-1 basis-[420px]">
              <h1 className="text-2xl font-semibold tracking-tight">Agent 节点库</h1>
              <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
                内置、用户全局与工程专属角色。复制到工程后可独立修改；发布全局需主动操作；引用位置按最新工作流计算。
              </p>
            </div>
            <div className="lib-head-actions flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  void refresh();
                }}
              >
                <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
                刷新
              </Button>
              <Button type="button" onClick={(event) => openEditor('new', undefined, event.currentTarget)}>
                <PlusIcon data-icon="inline-start" aria-hidden="true" />
                新建 Agent
              </Button>
            </div>
          </header>
          {missing.length > 0 && (
            <Alert variant="warning" className="lib-missing">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertTitle role="heading" aria-level={2}>
                缺失角色
              </AlertTitle>
              <AlertDescription className="flex flex-col gap-2.5">
                <p>
                  工程中的工作流引用了以下角色，但当前无法解析。可从同名全局/内置角色复制到工程，或到工作流中替换引用。
                </p>
                <ItemGroup className="lib-missing-list flex flex-col gap-2">
                  {missing.map((item) => {
                    const source =
                      agents?.find((agent) => agent.id === item.id && agent.scope !== 'project') ??
                      agents?.find((agent) => agent.name === item.id && agent.scope !== 'project');
                    return (
                      <Item
                        key={item.kind + ':' + item.id}
                        variant="outline"
                        size="sm"
                        className="flex-wrap bg-background/70"
                      >
                        <ItemContent className="min-w-0 gap-0.5">
                          <strong className="wrap-anywhere text-sm font-semibold">{item.id}</strong>
                          <small className="text-xs text-muted-foreground">{missingDependencyText(item)}</small>
                        </ItemContent>
                        {source ? (
                          <ItemActions>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={(event) => openImport(source, event.currentTarget)}
                            >
                              复制同名角色到工程
                            </Button>
                          </ItemActions>
                        ) : (
                          <ItemActions>
                            <small className="text-xs text-muted-foreground">
                              未在库中找到同名角色；请检查 Agent 节点库，或在运行前重新绑定。
                            </small>
                          </ItemActions>
                        )}
                      </Item>
                    );
                  })}
                </ItemGroup>
              </AlertDescription>
            </Alert>
          )}
          {error && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 wrap-anywhere">读取角色库失败：{error}</span>
                <Button type="button" size="sm" variant="outline" onClick={() => void retry()}>
                  重试
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {loading && !agents && !error && (
            <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner aria-hidden="true" />正在读取角色库…
            </div>
          )}
          {agents && (
            <>
              {groups.map((group) => (
                <section className="lib-section flex min-w-0 flex-col gap-3" key={group.scope}>
                  <header className="lib-section-head flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h2 className="flex items-center gap-2 text-base font-semibold">
                      {group.label}
                      <Badge variant="secondary" className="tabular-nums">
                        {group.items.length}
                      </Badge>
                    </h2>
                    {group.scope === 'global' && (
                      <small className="text-xs text-muted-foreground">只读；如需修改请复制到工程</small>
                    )}
                    {group.scope === 'project' && (
                      <small className="text-xs text-muted-foreground">
                        工程内可修改、发布或删除；引用位置按当前工作流计算
                      </small>
                    )}
                  </header>
                  {group.items.length ? (
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(310px,100%),1fr))] gap-4">
                      {group.items.map((agent) => {
                        const AgentIcon = agentIcons[agent.id] ?? UserIcon;
                        const removing = busyKey === 'remove:' + agent.id;
                        return (
                          <Card
                            size="sm"
                            className="lib-agent-card gap-0 p-0"
                            key={agent.scope + ':' + agent.id}
                          >
                            <CardHeader className="lib-agent-head flex flex-row items-start gap-2.5 px-4 pt-4 pb-0">
                              <AgentIcon
                                aria-hidden="true"
                                className="mt-0.5 size-4 shrink-0 text-primary"
                              />
                              <div className="flex min-w-0 flex-1 flex-col gap-1">
                                <CardTitle className="lib-row-title flex flex-wrap items-center gap-1.5 text-sm leading-snug font-semibold">
                                  <span className="min-w-0 wrap-anywhere">{agent.name}</span>
                                  <Badge variant="secondary">{agentScopeLabel(agent.scope)}</Badge>
                                  {agent.builtIn && <Badge variant="outline">内置只读</Badge>}
                                </CardTitle>
                                <code className="lib-code min-w-0 wrap-anywhere font-mono text-xs text-muted-foreground">
                                  {agent.id}
                                </code>
                              </div>
                            </CardHeader>
                            <CardContent className="flex flex-col gap-3 px-4 py-3">
                              <dl className="lib-agent-meta flex flex-col gap-1.5 text-xs">
                                <div className="flex gap-1.5">
                                  <dt className="w-8 shrink-0 text-muted-foreground">模型</dt>
                                  <dd className="min-w-0 wrap-anywhere">
                                    {agent.modelId ?? '使用工程默认模型'}
                                  </dd>
                                </div>
                                <div className="flex gap-1.5">
                                  <dt className="w-8 shrink-0 text-muted-foreground">引用</dt>
                                  <dd className="min-w-0 wrap-anywhere">
                                    {referenceSummary(agent.references)}
                                  </dd>
                                </div>
                              </dl>
                              {!!agent.references.length && (
                                <ul className="lib-ref-list flex flex-col gap-1 text-xs text-muted-foreground">
                                  {agent.references.slice(0, 4).map((reference, index) => (
                                    <li key={index} className="flex items-start gap-1.5">
                                      <NetworkIcon
                                        aria-hidden="true"
                                        className="mt-0.5 size-3.5 shrink-0 text-primary"
                                      />
                                      <span className="min-w-0 wrap-anywhere">
                                        {referenceLabel(reference)}
                                      </span>
                                    </li>
                                  ))}
                                  {agent.references.length > 4 && (
                                    <li className="text-muted-foreground">
                                      另有 {agent.references.length - 4} 处引用
                                    </li>
                                  )}
                                </ul>
                              )}
                            </CardContent>
                            <CardFooter className="lib-agent-actions mt-auto flex flex-wrap items-center gap-2">
                              {agent.scope === 'project' ? (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    onClick={(event) => openEditor('edit', agent, event.currentTarget)}
                                  >
                                    <PencilIcon data-icon="inline-start" aria-hidden="true" />
                                    编辑
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={(event) => openEditor('copy', agent, event.currentTarget)}
                                  >
                                    <CopyIcon data-icon="inline-start" aria-hidden="true" />
                                    复制
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={(event) => {
                                      trigger.current = event.currentTarget;
                                      setDialog({ kind: 'publish', agent });
                                    }}
                                  >
                                    <ArrowUpIcon data-icon="inline-start" aria-hidden="true" />
                                    发布为全局
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={(event) => {
                                      trigger.current = event.currentTarget;
                                      setDialog({ kind: 'references', agent });
                                    }}
                                  >
                                    查看引用
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="destructive"
                                    disabled={removing}
                                    onClick={(event) => void removeAgent(agent, event.currentTarget)}
                                  >
                                    {removing ? (
                                      <Spinner data-icon="inline-start" aria-hidden="true" />
                                    ) : (
                                      <Trash2Icon data-icon="inline-start" aria-hidden="true" />
                                    )}
                                    删除
                                  </Button>
                                </>
                              ) : (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    onClick={(event) => openImport(agent, event.currentTarget)}
                                  >
                                    <CopyIcon data-icon="inline-start" aria-hidden="true" />
                                    复制到工程
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={(event) => {
                                      trigger.current = event.currentTarget;
                                      setDialog({ kind: 'references', agent });
                                    }}
                                  >
                                    查看引用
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
                      {group.scope === 'project'
                        ? '工程中还没有专属角色。可从内置或全局角色复制到工程。'
                        : '没有这一类角色。'}
                    </p>
                  )}
                </section>
              ))}
              {!agents.length && (
                <Empty className="lib-empty text-foreground">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <UserIcon aria-hidden="true" />
                    </EmptyMedia>
                    <EmptyTitle>角色库为空</EmptyTitle>
                    <EmptyDescription>检查角色模板或在本机资源中创建角色后，可复制到工程使用。</EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button type="button" variant="outline" onClick={() => void retry()}>
                      重试
                    </Button>
                  </EmptyContent>
                </Empty>
              )}
            </>
          )}
        </div>
      </div>
      {dialog?.kind === 'import' && importSource && (
        <ImportAgentDialog
          trigger={trigger}
          projectId={project.id}
          source={importSource}
          onClose={() => setDialog(undefined)}
          onDone={async () => {
            notify('已复制角色到工程。');
            await refresh();
          }}
        />
      )}
      {dialog?.kind === 'publish' && (
        <PublishAgentDialog
          trigger={trigger}
          projectId={project.id}
          agent={dialog.agent}
          onClose={() => setDialog(undefined)}
          onDone={async () => {
            notify('已发布全局角色。');
            await refresh();
          }}
        />
      )}
      {dialog?.kind === 'references' && (
        <AgentReferencesDialog
          trigger={trigger}
          projectId={project.id}
          agent={dialog.agent}
          onClose={() => setDialog(undefined)}
        />
      )}
      {removeDialog && (
        <RemoveAgentDialog
          trigger={trigger}
          projectId={project.id}
          agent={removeDialog.agent}
          initialReferences={removeDialog.references}
          initialMessage={removeDialog.message}
          replacements={replacementPool(agents ?? [], removeDialog.agent)}
          onClose={() => setDialog(undefined)}
          onDone={async () => {
            notify('已删除工程角色“' + removeDialog.agent.name + '”。');
            await refresh();
          }}
        />
      )}
      {dialog?.kind === 'editor' && (
        <AgentEditor
          hidden={hidden}
          projectId={project.id}
          defaultModelId={project.defaultModelId}
          catalog={catalog}
          mode={dialog.mode}
          agent={dialog.agent}
          existingIds={(agents ?? []).map((agent) => agent.id)}
          onClose={() => {
            onEditing(false);
            setDialog(undefined);
            requestAnimationFrame(() => trigger.current?.focus());
          }}
          onDone={async (message) => {
            notify(message);
            await refresh();
          }}
        />
      )}
    </>
  );
}
