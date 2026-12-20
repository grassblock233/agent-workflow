import { useRef, useState } from 'react';
import type { Catalog, ProjectInfo, Resource, Workflow } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { workflowTemplateApi } from '../api/library';
import { useSuccessToast } from '../primitives/SuccessToasts';
import { simpleError } from '../projects/logic';
import ModuleEditor, { type ModuleEditorHandle } from './ModuleEditor';

type Template = Resource<Workflow>;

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
  const editor = useRef<ModuleEditorHandle>(null);
  const [preview, setPreview] = useState<Template>();
  const [sourceId, setSourceId] = useState(project.workflows[0]?.id ?? '');
  const source = project.workflows.find(row => row.id === sourceId);
  const [name, setName] = useState(source?.value.name ?? '');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  async function change(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setProblem('');
    try {
      await action();
      notify(message);
      await refresh();
    } catch (failure) {
      setProblem(simpleError(failure, '模板操作失败，请刷新后重试。'));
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
        <button className="proj-btn" disabled={busy} onClick={refresh}>刷新</button>
      </header>
      {(problem || error) && <p className="proj-alert" role="alert">{problem || error}</p>}
      {project.workflows.length > 0 && (
        <section className="lib-section">
          <header className="lib-section-head"><h2>从工程保存模板</h2></header>
          <p className="proj-hint">使用已保存的工作流，包含输入正文和节点配置。本机其他工程也可使用，请先检查敏感内容。角色、模型和被调用的工作流按目标工程解析。</p>
          <form className="lib-row" onSubmit={event => {
            event.preventDefault();
            if (!source || busy || !name.trim()) return;
            if (templates.some(row => row.value.name === name.trim())) {
              setProblem('已有同名模板，请更换模板名称。');
              return;
            }
            const { graph, layout } = source.value;
            void change(() => workflowTemplateApi.create({ name: name.trim(), graph, layout }), '已保存工作流模板');
          }}>
            <label className="proj-field lib-row-main">来源工作流
              <select value={sourceId} disabled={busy} onChange={event => {
                const id = event.target.value;
                setSourceId(id);
                setName(project.workflows.find(row => row.id === id)?.value.name ?? '');
              }}>
                {project.workflows.map(row => <option key={row.id} value={row.id}>{row.value.name}</option>)}
              </select>
            </label>
            <label className="proj-field lib-row-main">模板名称
              <input value={name} disabled={busy} onChange={event => setName(event.target.value)} />
            </label>
            <button className="proj-btn primary" disabled={busy || !source || !name.trim()}>保存为模板</button>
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
            {!rows.length && <p className="proj-hint">{builtIn ? '没有可用的内置模板。' : '尚未保存个人模板。'}</p>}
            <ul className="lib-list">
              {rows.map(row => (
                <li className="lib-row" key={row.id}>
                  <div className="lib-row-main">
                    <strong>{row.value.name}</strong>
                    <p className="proj-hint">{row.value.graph.nodes.map(n => n.label || n.id).join(' · ')}</p>
                  </div>
                  <div className="lib-row-actions">
                    <button className="proj-btn" disabled={busy} onClick={() => setPreview(row)}>只读预览</button>
                    <button className="proj-btn primary" disabled={busy} onClick={e => create(e.currentTarget, row.id)}>使用模板</button>
                    {!builtIn && <button className="proj-btn danger" disabled={busy} onClick={() => {
                      if (confirm('删除本机模板“' + row.value.name + '”？已创建的工作流将保留。'))
                        void change(() => workflowTemplateApi.remove(row), '已删除工作流模板');
                    }}>删除</button>}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
