import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { Catalog, Ports, ProjectInfo, ProjectModule, Resource } from '@weave/core/public';
import type { NodeCatalog } from '../api/index';
import { libraryApi, type LibraryModule, type LibraryReference } from '../api/library';
import { projects } from '../api/projects';
import Icon, { type IconName } from '../primitives/Icon';
import { describeProjectError, missingDependencyText } from '../projects/logic';
import ModuleEditorDialog from './ModuleEditorDialog';
import { ModuleMetaDialog, ModuleReferencesDialog } from './ModuleDialogs';
import { groupByScope, moduleScopeLabel, referenceSummary } from './logic';
import { copyModuleId, moduleGraphOf, modulePortsOf, projectModuleHistory } from '../workflow/moduleLogic';

const moduleIcons: Record<string, IconName> = {
  'git-baseline': 'git',
  'group-chat': 'people',
  'task-planning': 'list-task',
  'design-spec': 'file-earmark-ruled',
  'requirement-analysis': 'clipboard-data',
  'task-execution': 'check2-circle',
  'multi-agent-debate': 'chat-dots',
  'agent-execution': 'robot',
};

type ModuleCard = {
  id: string;
  name: string;
  scope: 'builtin' | 'project';
  description?: string;
  version?: number;
  versions: number[];
  inputs: Ports;
  outputs: Ports;
  references: LibraryReference[];
  builtIn: boolean;
  callable: boolean;
  resource?: Resource<ProjectModule>;
};

type DialogState =
  | { kind: 'create' }
  | { kind: 'copy'; card: ModuleCard }
  | { kind: 'references'; card: ModuleCard }
  | { kind: 'edit'; resource: Resource<ProjectModule>; references: LibraryReference[] };

function portText(ports: Ports): string {
  return (
    Object.entries(ports)
      .map(([name, type]) => name + ' · ' + type)
      .join('，') || '无'
  );
}

function buildCards(
  library: LibraryModule[] | undefined,
  history: Resource<ProjectModule>[],
  types: NodeCatalog | undefined,
): ModuleCard[] {
  const latestById = new Map<string, Resource<ProjectModule>>();
  const versionsById = new Map<string, number[]>();
  for (const row of history) {
    const existing = latestById.get(row.id);
    if (!existing || row.version > existing.version) latestById.set(row.id, row);
    versionsById.set(row.id, [...new Set([...(versionsById.get(row.id) ?? []), row.version])]);
  }
  const cards: ModuleCard[] = [];
  const seen = new Set<string>();
  const projectCard = (id: string, entry?: LibraryModule): ModuleCard => {
    const resource = latestById.get(id);
    const value = resource?.value;
    const graph = value ? moduleGraphOf(value) : undefined;
    const shape = graph ? modulePortsOf(value) : undefined;
    const versions = (
      versionsById.get(id)?.length
        ? versionsById.get(id)!
        : (entry?.versions ?? [entry?.version].filter((item): item is number => item != null))
    )
      .slice()
      .sort((a, b) => b - a);
    return {
      id,
      name: value?.name || entry?.name || id,
      scope: 'project',
      ...(value?.description ? { description: value.description } : {}),
      version: resource?.version ?? entry?.version,
      versions,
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
    const version = entry.version ?? node?.version;
    const versions = (
      entry.versions?.length ? entry.versions : [version].filter((item): item is number => item != null)
    )
      .slice()
      .sort((a, b) => b - a);
    return {
      id: entry.id,
      name: entry.name || node?.title || entry.id,
      scope: 'builtin',
      version,
      versions,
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
}: {
  project: ProjectInfo;
  catalog?: Catalog;
  types?: NodeCatalog;
  onReloadProject?: () => Promise<unknown> | unknown;
}) {
  const [modules, setModules] = useState<LibraryModule[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [busyKey, setBusyKey] = useState('');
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

  const history = useMemo(() => projectModuleHistory(project), [project]);
  const cards = useMemo(() => buildCards(modules, history, types), [modules, history, types]);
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

  async function removeModule(card: ModuleCard, event: ReactMouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (!card.resource || busyKey) return;
    if (
      !confirm(`删除工程模块“${card.name}”？引用它的工作流不会自动修改，可能需要重新选择端口或替换模块。`)
    )
      return;
    setBusyKey('remove:' + card.id);
    setProblem('');
    setNotice('');
    try {
      await projects.removeModule(project.id, card.id, card.resource.version);
      setNotice(`已删除模块“${card.name}”。`);
      await refresh();
    } catch (failure) {
      setProblem(describeProjectError(failure, 'library'));
    } finally {
      setBusyKey('');
    }
  }

  function open(event: ReactMouseEvent<HTMLButtonElement>, next: DialogState) {
    trigger.current = event.currentTarget;
    setProblem('');
    setDialog(next);
  }

  const existingIds = cards.map((card) => card.id);

  return (
    <div className="lib-page">
      <header className="lib-head">
        <div>
          <p className="lib-eyebrow">资源</p>
          <h1>模块库</h1>
          <p>
            内置模块与工程专属模块。工程模块可从空白创建、从工作流选区封装或复制，并编辑公开图与版本；内置特殊模块只读，仅能在工作流节点中配置。
          </p>
        </div>
        <div className="lib-head-actions">
          <button
            type="button"
            className="proj-btn primary"
            onClick={(event) => open(event, { kind: 'create' })}
          >
            <Icon name="plus-lg" size={14} /> 新建模块
          </button>
          <button
            type="button"
            className="proj-btn"
            onClick={() => {
              setNotice('');
              setProblem('');
              setLoading(true);
              void load();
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
              <h2>缺失模块</h2>
              <p>工作流引用了以下模块，但当前无法解析。可在工作流中替换模块节点，或检查模块资源来源。</p>
            </div>
          </header>
          <ul className="lib-missing-list">
            {missing.map((item) => (
              <li key={item.kind + ':' + item.id}>
                <div>
                  <strong>{item.id}</strong>
                  <small>{missingDependencyText(item)}</small>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && (
        <div className="proj-alert" role="alert">
          <span>读取模块库失败：{error}</span>
          <button
            type="button"
            className="proj-btn"
            onClick={() => {
              setLoading(true);
              setError('');
              void load();
            }}
          >
            重试
          </button>
        </div>
      )}
      {loading && !modules && !error && (
        <p className="proj-hint" role="status">
          正在读取模块库…
        </p>
      )}
      {(modules || cards.length > 0) && (
        <>
          {groups.map((group) => (
            <section className="lib-section" key={group.scope}>
              <header className="lib-section-head">
                <h2>
                  {group.label}
                  <span className="studio-count">{group.items.length}</span>
                </h2>
                {group.scope === 'project' && <small>工程专属模块 · 可编辑子图</small>}
              </header>
              {group.items.length ? (
                <div className="lib-agent-grid">
                  {group.items.map((card) => (
                    <article className="lib-card lib-agent-card" key={card.scope + ':' + card.id}>
                      <header className="lib-agent-head">
                        <Icon name={moduleIcons[card.id] ?? 'boxes'} size={26} />
                        <div className="lib-row-title">
                          <strong>{card.name}</strong>
                          <span className="proj-badge">{moduleScopeLabel(card.scope)}</span>
                          {card.version != null && <span className="proj-badge">v{card.version}</span>}
                          {card.builtIn ? (
                            <span className="proj-badge">仅可配置</span>
                          ) : (
                            <span className="proj-badge">可编辑</span>
                          )}
                          {!card.callable && <span className="proj-badge warn">不可调用</span>}
                        </div>
                        <code className="lib-code">{card.id}</code>
                      </header>
                      {card.description && <p className="lib-hint">{card.description}</p>}
                      <dl className="lib-agent-meta">
                        <div>
                          <dt>版本</dt>
                          <dd>
                            {card.version != null ? `当前 v${card.version}` : '未知版本'}
                            {card.versions.length > 1
                              ? ` · 可用 ${card.versions.map((version) => 'v' + version).join('、')}`
                              : ''}
                          </dd>
                        </div>
                        <div>
                          <dt>输入</dt>
                          <dd>{portText(card.inputs)}</dd>
                        </div>
                        <div>
                          <dt>输出</dt>
                          <dd>{portText(card.outputs)}</dd>
                        </div>
                        <div>
                          <dt>引用</dt>
                          <dd>{referenceSummary(card.references)}</dd>
                        </div>
                      </dl>
                      {!card.callable && !card.builtIn && (
                        <p className="proj-hint">
                          {card.resource
                            ? '这个模块缺少包含入口与出口的有效图，暂不可调用；可点击“编辑”修复图后保存新版本。'
                            : '缺少模块资源信息，请刷新模块库后重试。'}
                        </p>
                      )}
                      <footer className="lib-agent-actions">
                        {card.builtIn ? (
                          <>
                            <small className="lib-muted">内置特殊模块仅能在工作流节点中配置。</small>
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={(event) => open(event, { kind: 'references', card })}
                            >
                              查看引用
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="proj-btn primary"
                              disabled={!card.resource || !catalog || !types}
                              title={
                                !card.resource ? '缺少模块资源，请刷新后重试' : '编辑模块图并保存新版本'
                              }
                              onClick={(event) =>
                                open(event, {
                                  kind: 'edit',
                                  resource: card.resource!,
                                  references: card.references,
                                })
                              }
                            >
                              <Icon name="pencil-square" size={13} /> 编辑
                            </button>
                            <button
                              type="button"
                              className="proj-btn"
                              disabled={!card.resource || !card.callable}
                              title={
                                !card.callable ? '缺少可调用图，无法复制' : '基于当前模块图创建独立副本'
                              }
                              onClick={(event) => open(event, { kind: 'copy', card })}
                            >
                              <Icon name="copy" size={13} /> 复制
                            </button>
                            <button
                              type="button"
                              className="proj-btn"
                              onClick={(event) => open(event, { kind: 'references', card })}
                            >
                              查看引用
                            </button>
                            <button
                              type="button"
                              className="proj-btn danger"
                              disabled={!card.resource || busyKey !== ''}
                              onClick={(event) => void removeModule(card, event)}
                            >
                              <Icon name="trash3" size={13} /> 删除
                            </button>
                          </>
                        )}
                      </footer>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="lib-empty-line">
                  {group.scope === 'project' ? '工程中还没有专属模块。' : '没有内置模块。'}
                </p>
              )}
            </section>
          ))}
          {!cards.length && (
            <div className="lib-empty">
              <strong>模块库为空</strong>
              <p>可以新建一个空白工程模块，或从工作流选区封装为模块。</p>
              <button
                type="button"
                className="proj-btn primary"
                onClick={(event) => open(event, { kind: 'create' })}
              >
                <Icon name="plus-lg" size={13} /> 新建模块
              </button>
              <button
                type="button"
                className="proj-btn"
                onClick={() => {
                  setLoading(true);
                  void load();
                }}
              >
                重试
              </button>
            </div>
          )}
        </>
      )}
      {dialog?.kind === 'create' && (
        <ModuleMetaDialog
          trigger={trigger}
          projectId={project.id}
          mode="new"
          onClose={() => setDialog(undefined)}
          onDone={async (message) => {
            setNotice(message);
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
            setNotice(message);
            await refresh();
          }}
        />
      )}
      {dialog?.kind === 'references' && (
        <ModuleReferencesDialog
          trigger={trigger}
          title={dialog.card.name}
          references={dialog.card.references}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === 'edit' && (
        <ModuleEditorDialog
          trigger={trigger}
          projectId={project.id}
          module={dialog.resource}
          catalog={catalog}
          types={types}
          contexts={project.contexts}
          references={dialog.references}
          onClose={() => setDialog(undefined)}
          onSaved={async (message) => {
            setNotice(message);
            await refresh();
          }}
        />
      )}
    </div>
  );
}
