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
