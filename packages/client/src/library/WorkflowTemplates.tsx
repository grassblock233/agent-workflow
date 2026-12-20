import { useRef, useState } from 'react';
import type { Catalog, ProjectInfo, Resource, Workflow } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { workflowTemplateApi } from '../api/library';
import Icon, { type IconName } from '../primitives/Icon';
import { useErrorToast, useSuccessToast } from '../primitives/SuccessToasts';
import { simpleError } from '../projects/logic';
import ModuleEditor, { type ModuleEditorHandle } from './ModuleEditor';

type Template = Resource<Workflow>;

const templateIcons: Record<string, IconName> = {
  'agent-execution': 'robot',
  'group-chat': 'people',
  'requirement-analysis': 'clipboard-data',
  'task-execution': 'code-slash',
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
  const notify = useSuccessToast();
  const report = useErrorToast();
  const editor = useRef<ModuleEditorHandle>(null);
  const [preview, setPreview] = useState<Template>();
  const [sourceId, setSourceId] = useState(project.workflows[0]?.id ?? '');
  const source = project.workflows.find(row => row.id === sourceId);
  const [name, setName] = useState(source?.value.name ?? '');
  const [busy, setBusy] = useState(false);

  async function change(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    try {
      await action();
      notify(message);
      await refresh();
    } catch (failure) {
      report(simpleError(failure, '模板操作失败，请刷新后重试。'));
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
    <div className="lib-page">
      <header className="lib-head">
        <div>
          <h1>工作流模板库</h1>
          <p>从模板创建独立工作流。编辑副本不会影响模板，删除模板也不会影响已创建的工作流。</p>
        </div>
        <div className="lib-head-actions">
          <button className="proj-btn" disabled={busy} onClick={refresh}>
            <Icon name="arrow-clockwise" size={14} /> 刷新
          </button>
        </div>
      </header>
      {error && <p className="proj-alert" role="alert">{error}</p>}
      {project.workflows.length > 0 && (
        <section className="lib-card">
          <header className="lib-card-head">
            <div>
              <h2><Icon name="collection" size={17} /> 从工程保存模板</h2>
              <p>使用已保存的工作流，包含输入正文和节点配置。本机其他工程也可使用，请先检查敏感内容。角色、模型和被调用的工作流按目标工程解析。</p>
            </div>
          </header>
          <form className="lib-template-form" onSubmit={event => {
            event.preventDefault();
            if (!source || busy || !name.trim()) return;
            if (templates.some(row => row.value.name === name.trim())) {
              report('已有同名模板，请更换模板名称。');
              return;
            }
            const { graph, layout } = source.value;
            void change(() => workflowTemplateApi.create({ name: name.trim(), graph, layout }), '已保存工作流模板');
          }}>
            <label className="proj-field">来源工作流
              <select value={sourceId} disabled={busy} onChange={event => {
                const id = event.target.value;
                setSourceId(id);
                setName(project.workflows.find(row => row.id === id)?.value.name ?? '');
              }}>
                {project.workflows.map(row => <option key={row.id} value={row.id}>{row.value.name}</option>)}
              </select>
            </label>
            <label className="proj-field">模板名称
              <input value={name} disabled={busy} onChange={event => setName(event.target.value)} />
            </label>
            <button className="proj-btn primary" disabled={busy || !source || !name.trim()}>
              <Icon name="file-earmark-plus" size={14} /> 保存为模板
            </button>
          </form>
        </section>
      )}
      {[true, false].map(builtIn => {
        const rows = templates.filter(row => !!row.value.builtIn === builtIn);
        return (
          <section className="lib-section" key={String(builtIn)}>
            <header className="lib-section-head">
              <h2>{builtIn ? '内置模板' : '我的模板'} <span className="studio-count">{rows.length}</span></h2>
            </header>
            {!rows.length && <p className="lib-empty-line">{builtIn ? '没有可用的内置模板。' : '尚未保存个人模板。'}</p>}
            <div className="lib-agent-grid">
              {rows.map(row => (
                <article className="lib-card lib-agent-card" key={row.id} aria-label={row.value.name}>
                  <header className="lib-agent-head">
                    <Icon name={builtIn ? templateIcons[row.id] ?? 'diagram-3' : 'diagram-3'} size={17} />
                    <div className="lib-row-title">
                      <strong>{row.value.name}</strong>
                      <span className="proj-badge">{builtIn ? '内置' : '个人'}</span>
                    </div>
                    <span className="lib-muted">{row.value.graph.nodes.length} 个节点 · {row.value.graph.edges.length} 条连线</span>
                  </header>
                  <dl className="lib-agent-meta">
                    <div>
                      <dt>节点</dt>
                      <dd>{row.value.graph.nodes.map(n => n.label || n.id).join(' · ') || '无'}</dd>
                    </div>
                  </dl>
                  <footer className="lib-agent-actions">
                    <button className="proj-btn primary" disabled={busy} onClick={e => create(e.currentTarget, row.id)}>
                      <Icon name="copy" size={13} /> 使用模板
                    </button>
                    <button className="proj-btn" disabled={busy} onClick={() => setPreview(row)}>
                      <Icon name="eye" size={13} /> 只读预览
                    </button>
                    {!builtIn && <button className="proj-btn danger" disabled={busy} onClick={() => {
                      if (confirm('删除本机模板“' + row.value.name + '”？已创建的工作流将保留。'))
                        void change(() => workflowTemplateApi.remove(row), '已删除工作流模板');
                    }}><Icon name="trash3" size={13} /> 删除</button>}
                  </footer>
                </article>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
