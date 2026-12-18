import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { Catalog, ProjectInfo } from '@weave/core/public';
import { libraryApi, type LibraryAgent, type LibraryReference } from '../api/library';
import Icon, { type IconName } from '../primitives/Icon';
import { describeProjectError, errorCode, missingDependencyText } from '../projects/logic';
import {
  AgentReferencesDialog,
  ImportAgentDialog,
  PublishAgentDialog,
  RemoveAgentDialog,
} from './AgentDialogs';
import AgentEditorDialog, { type AgentEditorMode } from './AgentEditorDialog';
import AgentTestDialog from './AgentTestDialog';
import { agentScopeLabel, groupByScope, referenceLabel, referenceSummary, versionList } from './logic';

const agentIcons: Record<string, IconName> = {
  'analyst': 'chat-square-text',
  'code-writer': 'code-slash',
  'designer': 'vector-pen',
  'executor': 'terminal',
  'facilitator': 'mic',
  'graph-editor': 'diagram-3',
  'integrator': 'collection',
  'planner': 'kanban',
  'readonly-reviewer': 'eye',
  'requirements-reviewer': 'clipboard-check',
  'reviewer': 'shield-check',
  'super-agent': 'stars',
};

type Props = {
  project: ProjectInfo;
  catalog?: Catalog;
  onReloadProject: () => Promise<unknown> | unknown;
};

type ImportSource = Pick<LibraryAgent, 'id' | 'name' | 'scope' | 'version' | 'versions'> & {
  scope: 'builtin' | 'global';
};

type DialogState =
  | { kind: 'import'; source: ImportSource }
  | { kind: 'publish'; agent: LibraryAgent }
  | { kind: 'references'; agent: LibraryAgent }
  | { kind: 'remove'; agent: LibraryAgent; references: LibraryReference[]; message?: string }
  | { kind: 'editor'; mode: AgentEditorMode; agent?: LibraryAgent }
  | { kind: 'test'; agent: LibraryAgent };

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

export default function AgentLibrary({ project, catalog, onReloadProject }: Props) {
  const trigger = useRef<HTMLElement | null>(null);
  const [agents, setAgents] = useState<LibraryAgent[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');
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

  function openImport(agent: LibraryAgent, event: ReactMouseEvent<HTMLButtonElement>) {
    if (agent.scope === 'project') return;
    trigger.current = event.currentTarget;
    setDialog({ kind: 'import', source: { ...agent, scope: agent.scope } });
  }

  function openEditor(
    mode: AgentEditorMode,
    agent: LibraryAgent | undefined,
    event: ReactMouseEvent<HTMLButtonElement>,
  ) {
    trigger.current = event.currentTarget;
    setNotice('');
    setProblem('');
    setDialog({ kind: 'editor', mode, ...(agent ? { agent } : {}) });
  }

  function openTest(agent: LibraryAgent, event: ReactMouseEvent<HTMLButtonElement>) {
    if (!agent.value || typeof agent.value !== 'object') {
      setProblem('角色库缺少该角色的最新定义，请刷新后重试。');
      return;
    }
    trigger.current = event.currentTarget;
    setProblem('');
    setDialog({ kind: 'test', agent });
  }

  async function removeAgent(agent: LibraryAgent, event: ReactMouseEvent<HTMLButtonElement>) {
    trigger.current = event.currentTarget;
    if (agent.references.length) {
      setDialog({ kind: 'remove', agent, references: agent.references });
      return;
    }
    if (busyKey) return;
    setBusyKey('remove:' + agent.id);
    setProblem('');
    setNotice('');
    try {
      await libraryApi.removeAgent(project.id, agent.id, { expectedVersion: agent.version });
      setNotice('已删除工程角色“' + agent.name + '”。');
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
        setProblem(describeProjectError(failure, 'library'));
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
    <div className="lib-page">
      <header className="lib-head">
        <div>
          <p className="lib-eyebrow">资源</p>
          <h1>Agent 节点库</h1>
          <p>
            内置、用户全局与工程专属角色。复制到工程后可独立修改；发布全局需主动操作；引用位置按最新工作流计算。
          </p>
        </div>
        <div className="lib-head-actions">
          <button
            type="button"
            className="proj-btn primary"
            onClick={(event) => openEditor('new', undefined, event)}
          >
            <Icon name="plus-lg" size={14} /> 新建 Agent
          </button>
          <button
            type="button"
            className="proj-btn"
            onClick={() => {
              setNotice('');
              setProblem('');
              void refresh();
            }}
          >
            <Icon name="arrow-clockwise" size={14} /> 刷新
          </button>
        </div>
      </header>
      {notice && (
        <p className="proj-notice" role="status">
          <Icon name="check-lg" size={13} /> {notice}
        </p>
      )}
      {problem && (
        <p className="proj-alert" role="alert">
          {problem}
        </p>
      )}
      {missing.length > 0 && (
        <section className="lib-card lib-missing">
          <header className="lib-card-head">
            <div>
              <h2>缺失角色</h2>
              <p>
                工程中的工作流引用了以下角色，但当前无法解析。可从同名全局/内置角色复制到工程，或到工作流中替换引用。
              </p>
            </div>
          </header>
          <ul className="lib-missing-list">
            {missing.map((item) => {
              const source =
                agents?.find((agent) => agent.id === item.id && agent.scope !== 'project') ??
                agents?.find((agent) => agent.name === item.id && agent.scope !== 'project');
              return (
                <li key={item.kind + ':' + item.id}>
                  <div>
                    <strong>{item.id}</strong>
                    <small>{missingDependencyText(item)}</small>
                  </div>
                  {source ? (
                    <button
                      type="button"
                      className="proj-btn"
                      onClick={(event) => openImport(source, event)}
                    >
                      复制同名角色到工程
                    </button>
                  ) : (
                    <small className="lib-muted">
                      未在库中找到同名角色；请检查 Agent 节点库，或在运行前重新绑定。
                    </small>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {error && (
        <div className="proj-alert" role="alert">
          <span>读取角色库失败：{error}</span>
          <button type="button" className="proj-btn" onClick={() => void retry()}>
            重试
          </button>
        </div>
      )}
      {loading && !agents && !error && (
        <p className="proj-hint" role="status">
          正在读取角色库…
        </p>
      )}
      {agents && (
        <>
          {groups.map((group) => (
            <section className="lib-section" key={group.scope}>
              <header className="lib-section-head">
                <h2>
                  {group.label}
                  <span className="studio-count">{group.items.length}</span>
                </h2>
                {group.scope === 'global' && <small>只读；如需修改请复制到工程</small>}
                {group.scope === 'project' && (
                  <small>工程内可修改、发布或删除；引用位置按最新版工作流计算</small>
                )}
              </header>
              {group.items.length ? (
                <div className="lib-agent-grid">
                  {group.items.map((agent) => (
                    <article className="lib-card lib-agent-card" key={agent.scope + ':' + agent.id}>
                      <header className="lib-agent-head">
                        <Icon name={agentIcons[agent.id] ?? 'person'} size={26} />
                        <div className="lib-row-title">
                          <strong>{agent.name}</strong>
                          <span className="proj-badge">{agentScopeLabel(agent.scope)}</span>
                          <span className="proj-badge">v{agent.version}</span>
                          {agent.builtIn && <span className="proj-badge">内置只读</span>}
                        </div>
                        <code className="lib-code">{agent.id}</code>
                      </header>
                      <dl className="lib-agent-meta">
                        <div>
                          <dt>可用版本</dt>
                          <dd>
                            {versionList(agent)
                              .map((value) => 'v' + value)
                              .join('、')}
                          </dd>
                        </div>
                        <div>
                          <dt>模型</dt>
                          <dd>{agent.modelId ?? '使用工程默认模型'}</dd>
                        </div>
                        <div>
                          <dt>引用</dt>
                          <dd>{referenceSummary(agent.references)}</dd>
                        </div>
                      </dl>
                      {!!agent.references.length && (
                        <ul className="lib-ref-list">
                          {agent.references.slice(0, 4).map((reference, index) => (
                            <li key={index}>
                              <Icon name="diagram-3" size={13} />
                              <span>{referenceLabel(reference)}</span>
                            </li>
                          ))}
                          {agent.references.length > 4 && (
                            <li className="lib-muted">另有 {agent.references.length - 4} 处引用</li>
                          )}
                        </ul>
                      )}
                      <footer className="lib-agent-actions">
                        {agent.scope === 'project' ? (
                          <>
                            <button
                              type="button"
                              className="proj-btn primary"
                              onClick={(event) => openEditor('edit', agent, event)}
                            >
                              <Icon name="pencil-square" size={13} /> 编辑
                            </button>
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={(event) => openEditor('copy', agent, event)}
                            >
                              <Icon name="copy" size={13} /> 复制
                            </button>
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={(event) => openTest(agent, event)}
                            >
                              <Icon name="play-fill" size={13} /> 试运行
                            </button>
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={(event) => {
                                trigger.current = event.currentTarget;
                                setDialog({ kind: 'publish', agent });
                              }}
                            >
                              <Icon name="arrow-up" size={13} /> 发布为全局
                            </button>
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={(event) => {
                                trigger.current = event.currentTarget;
                                setDialog({ kind: 'references', agent });
                              }}
                            >
                              查看引用
                            </button>
                            <button
                              type="button"
                              className="proj-btn danger"
                              disabled={busyKey === 'remove:' + agent.id}
                              onClick={(event) => void removeAgent(agent, event)}
                            >
                              <Icon name="trash3" size={13} /> 删除
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="proj-btn primary"
                              onClick={(event) => openImport(agent, event)}
                            >
                              <Icon name="copy" size={13} /> 复制到工程
                            </button>
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={(event) => openTest(agent, event)}
                            >
                              <Icon name="play-fill" size={13} /> 试运行
                            </button>
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={(event) => {
                                trigger.current = event.currentTarget;
                                setDialog({ kind: 'references', agent });
                              }}
                            >
                              查看引用
                            </button>
                          </>
                        )}
                      </footer>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="lib-empty-line">
                  {group.scope === 'project'
                    ? '工程中还没有专属角色。可从内置或全局角色复制到工程。'
                    : '没有这一类角色。'}
                </p>
              )}
            </section>
          ))}
          {!agents.length && (
            <div className="lib-empty">
              <strong>角色库为空</strong>
              <p>检查角色模板或在本机资源中创建角色后，可复制到工程使用。</p>
              <button type="button" className="proj-btn" onClick={() => void retry()}>
                重试
              </button>
            </div>
          )}
        </>
      )}
      {dialog?.kind === 'import' && importSource && (
        <ImportAgentDialog
          trigger={trigger}
          projectId={project.id}
          source={importSource}
          onClose={() => setDialog(undefined)}
          onDone={async () => {
            setNotice('已复制角色到工程。');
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
            setNotice('已发布全局角色。');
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
            setNotice('已删除工程角色“' + removeDialog.agent.name + '”。');
            await refresh();
          }}
        />
      )}
      {dialog?.kind === 'editor' && (
        <AgentEditorDialog
          trigger={trigger}
          projectId={project.id}
          defaultModelId={project.defaultModelId}
          catalog={catalog}
          mode={dialog.mode}
          agent={dialog.agent}
          existingIds={(agents ?? []).map((agent) => agent.id)}
          onClose={() => setDialog(undefined)}
          onDone={async (message) => {
            setNotice(message);
            await refresh();
          }}
        />
      )}
      {dialog?.kind === 'test' && dialog.agent.value && (
        <AgentTestDialog
          trigger={trigger}
          projectId={project.id}
          definition={dialog.agent.value}
          onClose={() => setDialog(undefined)}
        />
      )}
    </div>
  );
}
