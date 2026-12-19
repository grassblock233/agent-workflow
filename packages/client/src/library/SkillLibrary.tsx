import Icon from '../primitives/Icon';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Resource, Workspace } from '@weave/contracts';
import { request } from '../api/index';
import DirectoryDialog from '../projects/DirectoryDialog';
import {
  describeProjectError,
  errorCode,
  projectHash,
  projectPageHash,
} from '../projects/logic';

type SkillItem = {
  skillKey: string;
  id: string;
  source: string;
  description: string;
  modelInvocable: boolean;
  userInvocable: boolean;
  enabled: boolean;
  writable: boolean;
  digest: string;
  references: number;
  alternatives?: { source: string; id: string; skillKey: string }[];
};
type SkillList = {
  revision: string;
  complete: boolean;
  items: SkillItem[];
  diagnostics: { code: string; message: string }[];
};
type SkillDetail = SkillItem & {
  content: string;
  files: { path: string; bytes: number; binary?: boolean }[];
  meta: Record<string, unknown>;
};
type SkillReferences = {
  source: string;
  id: string;
  scope?: string;
  roles: { scope: 'project' | 'global' | 'builtin'; agentId: string; name?: string }[];
  nodes: {
    workflowId?: string;
    moduleId?: string;
    nodeId: string;
    path?: string[];
    template?: string;
    role?: { scope: string; agentId: string };
  }[];
  activeRuns: number;
};

const roleScopeText: Record<string, string> = {
  project: '工程专属',
  global: '用户全局',
  builtin: '内置',
};

function roleScopeLabel(scope: string): string {
  return roleScopeText[scope] ?? scope;
}

function nodeLocationLabel(node: SkillReferences['nodes'][number]): string {
  const where = node.workflowId
    ? '工作流 ' + node.workflowId
    : node.moduleId
      ? '模块 ' + node.moduleId
      : '工程';
  const path = node.path?.length ? ' › ' + node.path.join(' › ') : '';
  return where + path + ' · 节点 ' + node.nodeId;
}
type Draft = { mode: 'new' | 'edit'; source: string; id: string; content: string; digest?: string };

function skillHeader(id: string) {
  return '---\nname: ' + JSON.stringify(id) + '\n';
}

function renameDraft(draft: Draft, id: string): Draft {
  const header = skillHeader(draft.id);
  // 只同步模板生成的名称，保留用户粘贴的自定义 frontmatter。
  const content = draft.content.startsWith(header)
    ? skillHeader(id) + draft.content.slice(header.length)
    : draft.content;
  return { ...draft, id, content };
}
type Impact = {
  kind: 'disable' | 'delete';
  item: SkillDetail;
  references?: SkillReferences;
};

const projectBase = (id: string) => 'projects/' + encodeURIComponent(id) + '/library/skills';

function skillError(cause: unknown, fallback: 'save' | 'library') {
  const code = errorCode(cause);
  if (code === 'SKILL_DIGEST_CHANGED' || code === 'DIGEST_CHANGED')
    return '技能内容已被外部修改（摘要冲突 409）。草稿已保留；请载入最新正文核对后再保存。';
  if (code === 'RESOURCE_REFERENCED') return '技能仍被角色、工作流或活动运行引用，无法删除；请先解除引用。';
  if (code === 'SKILL_SOURCE_READONLY') return '该来源只读，不能修改或删除；可复制到工程或本机来源后再编辑。';
  if (code === 'SKILL_CONFLICT') return '该来源已存在同名技能，请修改目标名称或来源后重试。';
  if (code === 'SKILL_INVALID') return '请检查 SKILL.md 的元数据和正文。name 必须与名称一致，纯数字名称请加引号。';
  return describeProjectError(cause, fallback);
}

function referenceCount(references: SkillReferences | undefined) {
  if (!references) return 0;
  return (
    (references.roles?.length ?? 0) +
    (references.nodes?.length ?? 0) +
    (references.activeRuns ?? 0)
  );
}

/**
 * 写接口按完整 SKILL.md（含 frontmatter）校验正文，而详情接口返回去掉 frontmatter 的正文。
 * 编辑时用已解析的元数据重建 frontmatter；未知字段由服务端写回时保留。
 */
function skillFileText(detail: SkillDetail) {
  if (/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(detail.content)) return detail.content;
  const meta = (detail.meta ?? {}) as Record<string, unknown>;
  const lines = ['---'];
  lines.push('name: ' + JSON.stringify(String(meta.name ?? detail.id)));
  lines.push(
    'description: ' + JSON.stringify(String(meta.description ?? detail.description ?? '')),
  );
  if (typeof meta.whenToUse === 'string' && meta.whenToUse)
    lines.push('whenToUse: ' + JSON.stringify(meta.whenToUse));
  if (meta.disableModelInvocation === true || meta.modelInvocable === false)
    lines.push('disable-model-invocation: true');
  if (meta.userInvocable === false) lines.push('user-invocable: false');
  lines.push('---', '', detail.content);
  return lines.join('\n');
}

export default function SkillLibrary({ projectId }: { projectId: string }) {
  const [list, setList] = useState<SkillList>();
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('');
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<SkillDetail>();
  const [filePath, setFilePath] = useState('SKILL.md');
  const [fileText, setFileText] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState('');
  const [importTarget, setImportTarget] = useState('project');
  const [importId, setImportId] = useState('');
  const [importPreview, setImportPreview] = useState<any>();
  const [importChooser, setImportChooser] = useState(false);
  const [references, setReferences] = useState<SkillReferences>();
  const [impact, setImpact] = useState<Impact>();
  const importTrigger = useRef<HTMLButtonElement>(null);
  const reloadRef = useRef<() => Promise<void>>(async () => undefined);
  const selectedRef = useRef<string | undefined>(selected);
  selectedRef.current = selected;
  const busyRef = useRef(false);
  busyRef.current = busy;

  const readReferences = useCallback(
    async (key: string) => {
      try {
        const next = await request<SkillReferences>(
          projectBase(projectId) + '/' + encodeURIComponent(key) + '/references',
        );
        setReferences(next);
        return next;
      } catch {
        setReferences(undefined);
        return undefined;
      }
    },
    [projectId],
  );

  const reload = useCallback(
    async (key?: string) => {
      setError('');
      try {
        const data = await request<SkillList>(projectBase(projectId) + '/scan', {}, 'POST');
        setList(data);
        const current = key ?? selectedRef.current;
        if (current && data.items.some((item) => item.skillKey === current)) {
          const next = await request<SkillDetail>(
            projectBase(projectId) + '/' + encodeURIComponent(current),
          );
          setSelected(current);
          setDetail(next);
          await readReferences(current);
        } else {
          setSelected(undefined);
          setDetail(undefined);
          setReferences(undefined);
        }
      } catch (cause) {
        setError(describeProjectError(cause, 'library'));
      }
    },
    [projectId, readReferences],
  );
  reloadRef.current = () => reload();

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const stream = new EventSource(
      '/api/v1/projects/' + encodeURIComponent(projectId) + '/capability-events',
    );
    // 写入请求进行中时忽略事件驱动的重扫，避免与写后刷新并发；写入完成路径会自行重载。
    const refresh = () => {
      if (busyRef.current) return;
      void reloadRef.current();
    };
    stream.addEventListener('skills.changed', refresh);
    // EventSource 会自动重连；首连已有挂载时的全量加载，断线重连后再重新拉取完整快照。
    let opened = false;
    stream.onopen = () => {
      if (opened) refresh();
      opened = true;
    };
    return () => {
      stream.removeEventListener('skills.changed', refresh);
      stream.onopen = null;
      stream.close();
    };
  }, [projectId]);

  async function choose(key: string) {
    selectedRef.current = key;
    setSelected(key);
    setError('');
    setNotice('');
    setImpact(undefined);
    setConflict(false);
    setFileText('');
    try {
      const next = await request<SkillDetail>(projectBase(projectId) + '/' + encodeURIComponent(key));
      setDetail(next);
      setFilePath('SKILL.md');
      await readReferences(key);
    } catch (cause) {
      setError(describeProjectError(cause, 'library'));
    }
  }
  async function readFile(path: string) {
    if (!selected) return;
    try {
      const next = await request<{ text: string; path: string }>(
        projectBase(projectId) + '/' + encodeURIComponent(selected) + '/file?path=' + encodeURIComponent(path),
      );
      setFilePath(path);
      setFileText(next.text);
    } catch (cause) {
      setError(describeProjectError(cause, 'library'));
    }
  }
  function startDraft(next: Draft) {
    setConflict(false);
    setError('');
    setNotice('');
    setImpact(undefined);
    setDraft(next);
  }
  async function saveDraft() {
    if (!draft || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setConflict(false);
    let savedKey: string | undefined = selectedRef.current;
    try {
      if (draft.mode === 'new') {
        const created = await request<SkillDetail>(projectBase(projectId), {
          source: draft.source,
          id: draft.id,
          content: draft.content,
        });
        savedKey = created.skillKey;
        selectedRef.current = created.skillKey;
        setSelected(created.skillKey);
        setDetail(created);
        setNotice('技能已创建。');
      } else {
        const edited = await request<SkillDetail>(
          projectBase(projectId) + '/' + encodeURIComponent(selectedRef.current ?? ''),
          { expectedDigest: draft.digest, content: draft.content },
          'PUT',
        );
        setDetail(edited);
        setNotice('技能正文已保存。');
      }
      setDraft(undefined);
      await reload(savedKey);
    } catch (cause) {
      const code = errorCode(cause);
      if (code === 'SKILL_DIGEST_CHANGED' || code === 'DIGEST_CHANGED') setConflict(true);
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function reloadLatest() {
    if (!selected) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const latest = await request<SkillDetail>(
        projectBase(projectId) + '/' + encodeURIComponent(selected),
      );
      setDetail(latest);
      setDraft({
        mode: 'edit',
        source: latest.source,
        id: latest.id,
        content: skillFileText(latest),
        digest: latest.digest,
      });
      setConflict(false);
      setFilePath('SKILL.md');
      setFileText('');
      setNotice('已载入磁盘上的最新正文；请核对后再保存。');
      await readReferences(selected);
      await reload();
    } catch (cause) {
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function setDisabled(item: SkillDetail, disabled: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const rows = await request<Resource<Workspace>[]>('workspaces');
      const workspace = rows.find((row) => row.id === projectId);
      if (!workspace) throw Error('RESOURCE_NOT_FOUND workspaces/' + projectId);
      const next = [...(workspace.value.disabledSkills ?? [])];
      const key = item.source + '/' + item.id;
      const index = next.findIndex((entry) => entry.source + '/' + entry.id === key);
      if (disabled && index < 0) next.push({ source: item.source, id: item.id });
      if (!disabled && index >= 0) next.splice(index, 1);
      await request(
        'workspaces',
        { id: projectId, expectedVersion: workspace.version, value: { ...workspace.value, disabledSkills: next } },
        'POST',
      );
      setImpact(undefined);
      setNotice(
        disabled
          ? '已禁用该技能：后续加载与资源读取会被拒绝；已发给模型的内容无法收回。'
          : '已恢复该技能。',
      );
      await reload();
    } catch (cause) {
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function askImpact(kind: Impact['kind'], item: SkillDetail) {
    if (busy) return;
    setError('');
    setNotice('');
    const current = references && detail?.skillKey === item.skillKey ? references : undefined;
    const refs = current ?? (await readReferences(item.skillKey));
    setImpact({ kind, item, ...(refs ? { references: refs } : {}) });
  }
  async function confirmImpact() {
    if (!impact || busy) return;
    if (impact.kind === 'disable') {
      await setDisabled(impact.item, true);
      return;
    }
    if (referenceCount(impact.references) > 0) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await request(
        projectBase(projectId) + '/' + encodeURIComponent(impact.item.skillKey),
        { expectedDigest: impact.item.digest },
        'DELETE',
      );
      setNotice('技能已删除。');
      setImpact(undefined);
      setSelected(undefined);
      setDetail(undefined);
      setReferences(undefined);
      setDraft(undefined);
      setFileText('');
      await reload();
    } catch (cause) {
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }

  function clearImportPreview() {
    setImportPreview(undefined);
  }
  async function previewImport() {
    setError('');
    setNotice('');
    if (!importPath.trim()) {
      setError('请选择本机技能目录或填写 .md 文件路径。');
      return;
    }
    try {
      const preview = await request<any>(projectBase(projectId) + '/import-preview', {
        path: importPath.trim(),
        targetSource: importTarget,
        ...(importId.trim() ? { targetId: importId.trim() } : {}),
      });
      setImportPreview(preview);
    } catch (cause) {
      setImportPreview(undefined);
      setError(skillError(cause, 'save'));
    }
  }
  async function confirmImport() {
    if (!importPreview || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const created = await request<SkillDetail>(projectBase(projectId) + '/import', {
        previewId: importPreview.previewId,
        expectedDigest: importPreview.digest,
      });
      setNotice('技能已导入。');
      setImportOpen(false);
      setImportPreview(undefined);
      setImportPath('');
      setImportId('');
      selectedRef.current = created.skillKey;
      setSelected(created.skillKey);
      setDetail(created);
      setFilePath('SKILL.md');
      setFileText('');
      await reload(created.skillKey);
    } catch (cause) {
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }

  const items = (list?.items ?? []).filter(
    (item) =>
      (!source || item.source === source) &&
      (!query || item.id.includes(query) || item.description.includes(query)),
  );
  const selectedItem = list?.items.find((item) => item.skillKey === selected);
  const filtered = !!(query.trim() || source);
  const referenced = referenceCount(impact?.references);
  return (
    <div className="lib-skill-page">
      <div className="cap-bar">
        <label className="proj-field cap-search">
          <Icon name="search" size={15} />
          <input
            type="search"
            aria-label="搜索技能"
            placeholder="搜索名称或描述"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="proj-field">
          <select aria-label="技能来源" value={source} onChange={(event) => setSource(event.target.value)}>
            <option value="">全部来源</option>
            {[...new Set((list?.items ?? []).map((item) => item.source))].map((value) => (
              <option key={value} value={value}>{value}</option>
            ))}
          </select>
        </label>
        <div className="cap-actions">
          <button type="button" className="proj-btn" onClick={() => void reload()}><Icon name="arrow-clockwise" size={14} />刷新</button>
          <button
            type="button"
            className="proj-btn"
            onClick={() => {
              setImportOpen((open) => !open);
              setImportPreview(undefined);
            }}
          >
            <Icon name="arrow-up" size={14} />导入
          </button>
          <button
            type="button"
            className="proj-btn primary"
            onClick={() =>
              startDraft({
                mode: 'new',
                source: 'project',
                id: '',
                content: skillHeader('') + 'description: 技能描述\n---\n\n技能正文\n',
              })
            }
          >
            <Icon name="plus-lg" size={14} />新建
          </button>
        </div>
      </div>
      {importOpen && (
        <section className="lib-section" aria-label="导入技能">
          <h3>导入技能</h3>
          <div className="lib-toolbar">
            <label className="proj-field">
              <span>本机技能目录或 .md 文件</span>
              <input
                value={importPath}
                placeholder="/path/to/skill 或 /path/to/SKILL.md"
                onChange={(event) => {
                  setImportPath(event.target.value);
                  clearImportPreview();
                }}
              />
            </label>
            <button
              ref={importTrigger}
              type="button"
              className="proj-btn"
              onClick={() => setImportChooser(true)}
            >
              选择目录
            </button>
            <label className="proj-field">
              <span>目标来源</span>
              <select
                value={importTarget}
                onChange={(event) => {
                  setImportTarget(event.target.value);
                  clearImportPreview();
                }}
              >
                <option value="project">project（工程）</option>
                <option value="local">local（本机）</option>
              </select>
            </label>
            <label className="proj-field">
              <span>目标名称（可选）</span>
              <input
                value={importId}
                onChange={(event) => {
                  setImportId(event.target.value);
                  clearImportPreview();
                }}
              />
            </label>
            <button type="button" className="proj-btn" onClick={() => void previewImport()}>
              预览导入
            </button>
            {importPreview && (
              <button type="button" className="proj-btn primary" disabled={busy} onClick={() => void confirmImport()}>
                确认导入
              </button>
            )}
          </div>
          {importPreview && (
            <div className="proj-hint" aria-label="导入预览">
              <p>
                目标来源 {importPreview.target?.source} · 目标名称 {importPreview.target?.id}
                {importPreview.target?.path ? ' · 写入位置 ' + importPreview.target.path : ''}
              </p>
              <p>
                摘要 {String(importPreview.digest).slice(0, 19)}… · 文件 {importPreview.files?.length ?? 0} ·{' '}
                {importPreview.bytes ?? 0} 字节
              </p>
              {(importPreview.files ?? []).map((file: any) => (
                <p key={file.path}>
                  {file.path} · {file.bytes} 字节{file.binary ? ' · 二进制' : ''}
                </p>
              ))}
              {(importPreview.issues ?? []).length ? (
                (importPreview.issues ?? []).map((issue: any, index: number) => (
                  <p key={index} className="proj-alert">
                    问题 {issue.code}: {issue.message}
                  </p>
                ))
              ) : (
                <p>问题：没有阻塞导入的问题。</p>
              )}
            </div>
          )}
          {importChooser && (
            <DirectoryDialog
              trigger={importTrigger}
              title="选择技能目录"
              description="浏览本机文件夹，选择包含 SKILL.md 的技能目录；选择后仍需预览并确认导入。"
              confirmLabel="选择此目录"
              confirmingLabel="正在选择目录…"
              onClose={() => setImportChooser(false)}
              onSelect={(selectedPath) => {
                setImportPath(selectedPath);
                setImportPreview(undefined);
              }}
            />
          )}
        </section>
      )}
      {error && (
        <div className="proj-alert" role="alert">
          <span>{error}</span>
          {conflict ? (
            <button type="button" className="proj-btn" disabled={busy} onClick={() => void reloadLatest()}>
              重新读取当前内容
            </button>
          ) : (
            <button type="button" className="proj-btn" onClick={() => void reload()}>重试</button>
          )}
        </div>
      )}
      {notice && <p className="proj-hint" role="status">{notice}</p>}
      {list && !list.complete && <p className="proj-alert">部分技能来源不可读，已保留可验证的条目。</p>}
      {list && list.diagnostics.length > 0 && (
        <div className="proj-hint">
          {list.diagnostics.map((item, index) => (
            <p key={item.code + index} className="proj-alert">
              诊断 {item.code}: {item.message}
            </p>
          ))}
        </div>
      )}
      {impact && (
        <section className="lib-section" aria-label={impact.kind === 'delete' ? '删除技能确认' : '禁用技能确认'}>
          <h3>
            {impact.kind === 'delete'
              ? '删除技能 ' + impact.item.source + '/' + impact.item.id
              : '禁用技能 ' + impact.item.source + '/' + impact.item.id}
          </h3>
          {impact.kind === 'disable' ? (
            <p className="proj-hint">
              禁用会立即阻止后续加载与资源读取；<strong>已经发给模型的内容无法收回</strong>。当前活动运行按既定快照继续。
            </p>
          ) : (
            <p className="proj-hint">
              删除仅影响受管来源副本；角色、工作流或活动运行仍在引用时服务端会拒绝删除。
            </p>
          )}
          <div className="proj-hint">
            <p>
              当前工程引用范围：角色 {impact.references?.roles?.length ?? '未知'} · 工作流节点{' '}
              {impact.references?.nodes?.length ?? '未知'} · 活动运行 {impact.references?.activeRuns ?? '未知'}（仅当前工程）
            </p>
            {!impact.references && (
              <p className="proj-alert">未能读取引用范围；删除将由服务端最终校验，禁用仍会生效。</p>
            )}
            {(impact.references?.roles ?? []).map((role) => (
              <p key={role.scope + ':' + role.agentId}>
                受影响角色 {role.name || role.agentId}（{roleScopeLabel(role.scope)}）
              </p>
            ))}
            {(impact.references?.nodes ?? []).map((node, index) => (
              <p key={index}>
                受影响节点 {nodeLocationLabel(node)}
                {node.role ? ' · 角色 ' + (node.role.agentId) + '（' + roleScopeLabel(node.role.scope) + '）' : ''}
              </p>
            ))}
            {(impact.references?.activeRuns ?? 0) > 0 && (
              <p>活动运行 {impact.references?.activeRuns} 个：禁用会阻止新的加载与资源读取。</p>
            )}
            <p className="lib-hint">其他未打开的工程可能仍引用本机共享资源；这里的引用只覆盖当前工程。</p>
          </div>
          <div className="lib-toolbar">
            <button
              type="button"
              className="proj-btn primary"
              disabled={busy || (impact.kind === 'delete' && referenced > 0)}
              onClick={() => void confirmImpact()}
            >
              {impact.kind === 'delete' ? '确认删除' : '确认禁用'}
            </button>
            <button type="button" className="proj-btn" disabled={busy} onClick={() => setImpact(undefined)}>
              取消
            </button>
            {impact.kind === 'delete' && referenced > 0 && (
              <span className="proj-hint">仍有引用，请先解除角色、工作流与活动运行引用后再删除。</span>
            )}
          </div>
        </section>
      )}
      {draft && (
        <section className="lib-section" aria-label="技能编辑">
          <h3>{draft.mode === 'new' ? '新建技能' : '编辑技能'}</h3>
          <div className="lib-toolbar">
            <label className="proj-field">
              <span>来源</span>
              <select
                value={draft.source}
                disabled={draft.mode === 'edit'}
                onChange={(event) => setDraft({ ...draft, source: event.target.value })}
              >
                <option value="project">project（工程）</option>
                <option value="local">local（本机）</option>
              </select>
            </label>
            <label className="proj-field">
              <span>名称</span>
              <input
                value={draft.id}
                disabled={draft.mode === 'edit'}
                placeholder="code-review"
                onChange={(event) => setDraft(renameDraft(draft, event.target.value))}
              />
            </label>
            {draft.mode === 'edit' && (
              <span className="lib-hint">
                {conflict
                  ? '磁盘内容已变化，草稿未覆盖；载入最新正文后可核对再保存。'
                  : '编辑按整包摘要校验；保存期间文件被修改会返回 409 并保留草稿。'}
              </span>
            )}
          </div>
          <label className="proj-field">
            <span>SKILL.md</span>
            <textarea
              rows={14}
              value={draft.content}
              onChange={(event) => setDraft({ ...draft, content: event.target.value })}
            />
          </label>
          <div className="lib-toolbar">
            <button type="button" className="proj-btn primary" disabled={busy} onClick={() => void saveDraft()}>
              {busy ? '正在保存…' : '保存'}
            </button>
            {conflict && (
              <button type="button" className="proj-btn" disabled={busy} onClick={() => void reloadLatest()}>
                载入最新正文
              </button>
            )}
            <button
              type="button"
              className="proj-btn"
              onClick={() => {
                setDraft(undefined);
                setConflict(false);
              }}
            >
              取消
            </button>
          </div>
        </section>
      )}
      <div className="lib-skill-layout">
        <div className="cap-directory">
          <h3>技能列表 <span className="studio-count">{items.length}</span></h3>
          <ul className="lib-skill-list" aria-label="技能列表">
            {items.map((item) => (
              <li key={item.skillKey}>
                <button
                  type="button"
                  className={'lib-skill-row' + (selected === item.skillKey ? ' active' : '')}
                  onClick={() => void choose(item.skillKey)}
                >
                  <strong><Icon name="file-earmark-text" size={15} />{item.id}</strong>
                  <small>
                    <span className="cap-state" data-enabled={item.enabled}>{item.enabled ? '启用' : '已禁用'}</span>
                    {item.source} · 引用 {item.references}
                    {(item.alternatives?.length ?? 0) > 0 ? ' · 同名来源 ' + item.alternatives!.length : ''}
                  </small>
                </button>
              </li>
            ))}
            {!items.length && (
              <li className="lib-hint">
                {!list ? '正在加载技能…' : filtered ? '没有匹配的技能' : '还没有发现技能'}
              </li>
            )}
          </ul>
        </div>
        <section className="lib-skill-detail" aria-label="技能详情">
          {!detail && <p className="cap-placeholder"><Icon name="file-earmark-text" size={30} />选择技能，查看正文、来源和引用。</p>}
          {detail && (
            <>
              <header className="lib-section-head">
                <h2>{detail.id}</h2>
                <span className="lib-code">{detail.source}</span>
              </header>
              <p>{detail.description}</p>
              <p className="lib-hint">
                模型调用：{detail.modelInvocable ? '允许' : '禁止'} · 用户调用：{detail.userInvocable ? '允许' : '禁止'} ·
                摘要 {detail.digest.slice(0, 19)}… · 当前工程引用 {selectedItem?.references ?? detail.references ?? 0}
              </p>
              {selectedItem?.alternatives?.length ? (
                <p className="lib-hint">
                  同名来源（按来源优先级使用 {detail.source}）：
                  {selectedItem.alternatives.map((alternative) => (
                    <button
                      key={alternative.skillKey}
                      type="button"
                      className="proj-btn"
                      onClick={() => void choose(alternative.skillKey)}
                    >
                      {alternative.source}/{alternative.id}
                    </button>
                  ))}
                </p>
              ) : (
                <p className="lib-hint">没有同名来源冲突。</p>
              )}
              <div className="lib-toolbar">
                {detail.writable && (
                  <button
                    type="button"
                    className="proj-btn"
                    onClick={() =>
                      startDraft({
                        mode: 'edit',
                        source: detail.source,
                        id: detail.id,
                        content: skillFileText(detail),
                        digest: detail.digest,
                      })
                    }
                  >
                    编辑
                  </button>
                )}
                {detail.enabled ? (
                  <button type="button" className="proj-btn" disabled={busy} onClick={() => void askImpact('disable', detail)}>
                    禁用
                  </button>
                ) : (
                  <button type="button" className="proj-btn" disabled={busy} onClick={() => void setDisabled(detail, false)}>
                    启用
                  </button>
                )}
                {detail.writable && (
                  <button type="button" className="proj-btn" disabled={busy} onClick={() => void askImpact('delete', detail)}>
                    删除
                  </button>
                )}
                <button type="button" className="proj-btn" onClick={() => void readFile('SKILL.md')}>查看正文</button>
              </div>
              {!detail.writable && <p className="proj-hint">该来源只读；可查看正文与附属文件，或在新技能中填写相同正文后保存到受管来源。</p>}
              <section className="lib-section" aria-label="技能引用">
                <h4>引用关系</h4>
                {references ? (
                  <>
                    <p className="proj-hint">
                      当前工程引用：角色 {references.roles?.length ?? 0} · 工作流节点{' '}
                      {references.nodes?.length ?? 0} · 活动运行 {references.activeRuns ?? 0}
                    </p>
                    {references.roles?.map((role) => (
                      <p key={role.scope + ':' + role.agentId} className="proj-hint">
                        角色 {role.name || role.agentId}（{roleScopeLabel(role.scope)}）{' '}
                        <a
                          className="proj-btn"
                          style={{ textDecoration: 'none' }}
                          href={'#' + projectPageHash(projectId, 'agents')}
                        >
                          打开角色库
                        </a>
                      </p>
                    ))}
                    {references.nodes?.map((node, index) => (
                      <p key={index} className="proj-hint">
                        {nodeLocationLabel(node)}
                        {node.role ? ' · 角色 ' + node.role.agentId + '（' + roleScopeLabel(node.role.scope) + '）' : ''}
                        {node.template ? ' · 模板 ' + node.template : ''}{' '}
                        {node.workflowId && (
                          <a
                            className="proj-btn"
                            style={{ textDecoration: 'none' }}
                            href={'#' + projectHash(projectId, node.workflowId)}
                          >
                            打开工作流
                          </a>
                        )}
                      </p>
                    ))}
                    {(references.roles?.length ?? 0) +
                      (references.nodes?.length ?? 0) +
                      (references.activeRuns ?? 0) ===
                      0 && <p className="proj-hint">当前工程没有角色或工作流引用。</p>}
                    {(references.roles?.length ?? 0) > 0 ||
                    (references.nodes?.length ?? 0) > 0 ? (
                      <p className="lib-hint">
                        引用按当前角色与节点位置统计；角色按作用域与 ID 去重，节点按所在位置列出。
                      </p>
                    ) : null}
                    {(references.activeRuns ?? 0) > 0 && (
                      <p className="lib-hint">活动运行 {references.activeRuns} 个：禁用后无法再加载该技能或读取其资源。</p>
                    )}
                    <p className="lib-hint">引用范围仅覆盖当前工程；本机共享来源可能被其他未打开工程引用。</p>
                  </>
                ) : (
                  <p className="proj-hint">正在读取引用关系…</p>
                )}
              </section>
              <h4>技能文件</h4>
              {detail.files.length > 0 && (
                <ul className="lib-toolbar" aria-label="技能文件">
                  {detail.files.map((file) => (
                    <li key={file.path}>
                      <button type="button" className="proj-btn" onClick={() => void readFile(file.path)}>
                        {file.path}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {filePath !== 'SKILL.md' && fileText && <p className="lib-hint">当前查看：{filePath}</p>}
              <pre className="library-tool-text">{fileText || detail.content}</pre>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
