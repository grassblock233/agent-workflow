import { useCallback, useEffect, useRef, useState } from 'react';
import type { Catalog, Resource, Workspace } from '@weave/contracts';
import { request } from '../api/index';
import { describeProjectError } from '../projects/logic';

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
type Draft = { mode: 'new' | 'edit'; source: string; id: string; content: string; digest?: string };

const projectBase = (id: string) => 'projects/' + encodeURIComponent(id) + '/library/skills';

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
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState('');
  const [importTarget, setImportTarget] = useState('project');
  const [importId, setImportId] = useState('');
  const [importPreview, setImportPreview] = useState<any>();
  const [references, setReferences] = useState<any>();
  const reloadRef = useRef<() => Promise<void>>(async () => undefined);

  const reload = useCallback(async () => {
    setError('');
    try {
      const data = await request<SkillList>(projectBase(projectId) + '/scan', {}, 'POST');
      setList(data);
      if (selected && data.items.some((item) => item.skillKey === selected)) {
        const next = await request<SkillDetail>(projectBase(projectId) + '/' + encodeURIComponent(selected));
        setDetail(next);
      } else {
        setSelected(undefined);
        setDetail(undefined);
      }
    } catch (cause) {
      setError(describeProjectError(cause, 'library'));
    }
  }, [projectId, selected]);
  reloadRef.current = reload;

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource(
      '/api/v1/projects/' + encodeURIComponent(projectId) + '/capability-events',
    );
    const refresh = () => void reloadRef.current();
    source.addEventListener('skills.changed', refresh);
    return () => {
      source.removeEventListener('skills.changed', refresh);
      source.close();
    };
  }, [projectId]);

  async function choose(key: string) {
    setSelected(key);
    setError('');
    setFileText('');
    try {
      const next = await request<SkillDetail>(projectBase(projectId) + '/' + encodeURIComponent(key));
      setDetail(next);
      setFilePath('SKILL.md');
      try {
        setReferences(
          await request(projectBase(projectId) + '/' + encodeURIComponent(key) + '/references'),
        );
      } catch {
        setReferences(undefined);
      }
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
  async function saveDraft() {
    if (!draft || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (draft.mode === 'new') {
        const created = await request<SkillDetail>(projectBase(projectId), {
          source: draft.source,
          id: draft.id,
          content: draft.content,
        });
        setSelected(created.skillKey);
        setDetail(created);
        setNotice('技能已创建。');
      } else {
        const edited = await request<SkillDetail>(
          projectBase(projectId) + '/' + encodeURIComponent(selected ?? ''),
          { expectedDigest: draft.digest, content: draft.content },
          'PUT',
        );
        setDetail(edited);
        setNotice('技能正文已保存。');
      }
      setDraft(undefined);
      await reload();
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!detail || !detail.writable || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await request(projectBase(projectId) + '/' + encodeURIComponent(detail.skillKey), {
        expectedDigest: detail.digest,
      }, 'DELETE');
      setNotice('技能已删除。');
      setSelected(undefined);
      setDetail(undefined);
      await reload();
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function toggle(item: SkillItem) {
    setError('');
    setNotice('');
    try {
      const rows = await request<Resource<Workspace>[]>('workspaces');
      const workspace = rows.find((row) => row.id === projectId);
      if (!workspace) throw Error('RESOURCE_NOT_FOUND workspaces/' + projectId);
      const disabled = [...(workspace.value.disabledSkills ?? [])];
      const key = item.source + '/' + item.id;
      const index = disabled.findIndex((entry) => entry.source + '/' + entry.id === key);
      if (index >= 0) disabled.splice(index, 1);
      else disabled.push({ source: item.source, id: item.id });
      await request('workspaces', {
        id: projectId,
        expectedVersion: workspace.version,
        value: { ...workspace.value, disabledSkills: disabled },
      }, 'POST');
      setNotice(item.enabled ? '已禁止该技能在新运行中加载。' : '已恢复该技能。');
      await reload();
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    }
  }

  async function previewImport() {
    setError('');
    setNotice('');
    try {
      const preview = await request<any>(projectBase(projectId) + '/import-preview', {
        path: importPath.trim(),
        targetSource: importTarget,
        ...(importId.trim() ? { targetId: importId.trim() } : {}),
      });
      setImportPreview(preview);
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    }
  }
  async function confirmImport() {
    if (!importPreview) return;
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
      setSelected(created.skillKey);
      setDetail(created);
      await reload();
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }

  const items = (list?.items ?? []).filter(
    (item) =>
      (!source || item.source === source) &&
      (!query || item.id.includes(query) || item.description.includes(query)),
  );
  return (
    <div className="lib-skill-page">
      <div className="lib-toolbar">
        <label className="proj-field">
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
        <button type="button" className="proj-btn" onClick={() => void reload()}>刷新</button>
        <button
          type="button"
          className="proj-btn primary"
          onClick={() =>
            setDraft({
              mode: 'new',
              source: 'project',
              id: '',
              content: '---\nname: new-skill\ndescription: 技能描述\n---\n\n技能正文\n',
            })
          }
        >
          新建
        </button>
        <button
          type="button"
          className="proj-btn"
          onClick={() => {
            setImportOpen((open) => !open);
            setImportPreview(undefined);
          }}
        >
          导入
        </button>
      </div>
      {importOpen && (
        <section className="lib-section" aria-label="导入技能">
          <div className="lib-toolbar">
            <label className="proj-field">
              <span>本机技能目录或 .md 文件</span>
              <input
                value={importPath}
                placeholder="/path/to/skill"
                onChange={(event) => setImportPath(event.target.value)}
              />
            </label>
            <label className="proj-field">
              <span>目标来源</span>
              <select value={importTarget} onChange={(event) => setImportTarget(event.target.value)}>
                <option value="project">project（工程）</option>
                <option value="local">local（本机）</option>
              </select>
            </label>
            <label className="proj-field">
              <span>目标名称（可选）</span>
              <input value={importId} onChange={(event) => setImportId(event.target.value)} />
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
            <div className="proj-hint">
              <p>
                目标 {importPreview.target?.source}/{importPreview.target?.id} · 摘要{' '}
                {String(importPreview.digest).slice(0, 19)}… · 文件 {importPreview.files?.length ?? 0} ·{' '}
                {importPreview.bytes ?? 0} 字节
              </p>
              {(importPreview.files ?? []).map((file: any) => (
                <p key={file.path}>
                  {file.path} · {file.bytes} 字节{file.binary ? ' · 二进制' : ''}
                </p>
              ))}
              {(importPreview.issues ?? []).map((issue: any, index: number) => (
                <p key={index} className="proj-alert">
                  {issue.code}: {issue.message}
                </p>
              ))}
            </div>
          )}
        </section>
      )}
      {error && (
        <div className="proj-alert" role="alert">
          <span>{error}</span>
          <button type="button" className="proj-btn" onClick={() => void reload()}>重试</button>
        </div>
      )}
      {notice && <p className="proj-hint" role="status">{notice}</p>}
      {list && !list.complete && <p className="proj-alert">部分技能来源不可读，已保留可验证的条目。</p>}
      {draft && (
        <section className="lib-section" aria-label="技能编辑">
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
                onChange={(event) => setDraft({ ...draft, id: event.target.value })}
              />
            </label>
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
            <button type="button" className="proj-btn" onClick={() => setDraft(undefined)}>取消</button>
          </div>
        </section>
      )}
      <div className="lib-skill-layout">
        <ul className="lib-skill-list" aria-label="技能列表">
          {items.map((item) => (
            <li key={item.skillKey}>
              <button
                type="button"
                className={'lib-skill-row' + (selected === item.skillKey ? ' active' : '')}
                onClick={() => void choose(item.skillKey)}
              >
                <strong>{item.id}</strong>
                <small>{item.source} · {item.enabled ? '启用' : '已禁用'} · 引用 {item.references}</small>
              </button>
            </li>
          ))}
          {!items.length && <li className="lib-hint">{list ? '没有匹配的技能' : '正在加载技能…'}</li>}
        </ul>
        <section className="lib-skill-detail" aria-label="技能详情">
          {!detail && <p className="proj-hint">从左侧选择一个技能查看正文、来源和引用。</p>}
          {detail && (
            <>
              <header className="lib-section-head">
                <h2>{detail.id}</h2>
                <span className="lib-code">{detail.source}</span>
              </header>
              <p>{detail.description}</p>
              <p className="lib-hint">
                模型调用：{detail.modelInvocable ? '允许' : '禁止'} · 用户调用：{detail.userInvocable ? '允许' : '禁止'} ·
                摘要 {detail.digest.slice(0, 19)}…
              </p>
              <div className="lib-toolbar">
                {detail.writable && (
                  <button
                    type="button"
                    className="proj-btn"
                    onClick={() =>
                      setDraft({
                        mode: 'edit',
                        source: detail.source,
                        id: detail.id,
                        content: detail.content,
                        digest: detail.digest,
                      })
                    }
                  >
                    编辑
                  </button>
                )}
                <button type="button" className="proj-btn" onClick={() => void toggle(detail)}>
                  {detail.enabled ? '禁用' : '启用'}
                </button>
                {detail.writable && (
                  <button type="button" className="proj-btn" disabled={busy} onClick={() => void remove()}>
                    删除
                  </button>
                )}
                <button type="button" className="proj-btn" onClick={() => void readFile('SKILL.md')}>查看正文</button>
              </div>
              {references && (
                <div className="proj-hint">
                  <p>
                    当前工程引用：角色版本 {references.roleVersions?.length ?? 0} · 工作流节点{' '}
                    {references.nodes?.length ?? 0} · 活动运行 {references.activeRuns ?? 0}
                  </p>
                  {(references.roleVersions ?? []).map((role: any) => (
                    <p key={role.agentId + ':' + role.version}>
                      角色 {role.name || role.agentId} v{role.version}
                    </p>
                  ))}
                  {(references.nodes ?? []).map((node: any, index: number) => (
                    <p key={index}>
                      工作流 {node.workflowId} · 节点 {node.nodeId}
                    </p>
                  ))}
                </div>
              )}
              {detail.files.length > 0 && (
                <ul className="lib-toolbar">
                  {detail.files.map((file) => (
                    <li key={file.path}>
                      <button type="button" className="proj-btn" onClick={() => void readFile(file.path)}>
                        {file.path}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <pre className="library-tool-text">{fileText || detail.content}</pre>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
