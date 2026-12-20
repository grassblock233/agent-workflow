import { useSuccessToast } from '../primitives/SuccessToasts';
import { useRef, useState, useImperativeHandle, type Ref } from 'react';
import type { Catalog, ProjectModule, Resource, Workflow } from '@weave/contracts';
import type { LibraryReference } from '../api/library';
import { projects } from '../api/projects';
import type { NodeCatalog } from '../api/index';
import Icon from '../primitives/Icon';
import { ModuleCardPanel, type CardTab } from '../projects/SideCard';
import Editor, { exportGraphJson, type EditorActions, type EditorState, type EditorProject } from '../workflow/Editor';
import { blankModuleGraph, checkModuleEndpoints, modulePortChanges } from '../workflow/moduleLogic';
import { referenceLabel } from './logic';

function workflowResource(resource: Resource<ProjectModule>): Resource<Workflow> {
  return {
    id: resource.id,
    version: resource.version,
    value: {
      name: resource.value.name || resource.id,
      graph: resource.value.graph ?? blankModuleGraph(),
      ...(resource.value.layout ? { layout: resource.value.layout } : {}),
    },
  };
}

export type ModuleSelection = {
  resource: Resource<ProjectModule>;
  references: LibraryReference[];
  readOnly?: boolean;
};

export type ModuleEditorHandle = {
  actions?: EditorActions;
  canLeave: () => boolean;
};

export default function ModuleEditor({
  templatePreview = false,
  selection: { resource: module, references, readOnly = false },
  projectId,
  catalog,
  types,
  active,
  editorRef,
  onClose,
  onSaved,
}: {
  templatePreview?: boolean;
  selection: ModuleSelection;
  projectId: string;
  catalog: Catalog;
  types: NodeCatalog;
  active: boolean;
  editorRef: Ref<ModuleEditorHandle>;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
}) {
  const notify = useSuccessToast();
  const [source, setSource] = useState(module);
  const [description, setDescription] = useState(module.value.description ?? '');
  const [key, setKey] = useState(0);
  const [state, setState] = useState<EditorState>();
  const [actions, setActions] = useState<EditorActions>();
  const [tab, setTab] = useState<CardTab>('nodes');
  const [collapsed, setCollapsed] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const busy = !actions || !state || state.busy;
  const dirty = state?.dirty || description !== (source.value.description ?? '');
  const canLeave = () => !busy && (!dirty || confirm('放弃未保存的模块更改并离开？'));
  useImperativeHandle(editorRef, () => ({ actions: readOnly ? undefined : actions, canLeave }));

  function updateState(next: EditorState) {
    setState(next);
    if (next.selected !== state?.selected) {
      setTab(next.node && next.node.type !== 'memory' ? 'properties' : 'nodes');
      if (next.node && next.node.type !== 'memory') setCollapsed(false);
    }
  }

  function moduleValue(workflow: Workflow): ProjectModule {
    return {
      name: workflow.name,
      ...(description.trim() ? { description: description.trim() } : {}),
      graph: workflow.graph,
      ...(workflow.layout ? { layout: workflow.layout } : {}),
    };
  }
  function nextCopyId() {
    const used = new Set((types?.projectModules ?? []).map((row) => row.id));
    let id = source.id + '-copy';
    if (!used.has(id)) return id;
    for (let index = 2; ; index++) {
      id = source.id + '-copy-' + index;
      if (!used.has(id)) return id;
    }
  }
  const projectApi: EditorProject = {
    validate: async (graph) => {
      checkModuleEndpoints(graph);
      // The validation endpoint treats a root as runnable. Module arguments come from its caller.
      const probe = structuredClone(graph);
      const inputs = probe.nodes.find((node) => node.type === 'start')?.config.outputs;
      if (Array.isArray(inputs)) {
        for (const port of inputs) {
          if (port && typeof port === 'object' && port.required !== false && port.default === undefined)
            port.default = '';
        }
      }
      await projects.validate(projectId, probe);
    },
    save: async (workflow, expectedVersion) => {
      checkModuleEndpoints(workflow.graph);
      const changes = modulePortChanges(source.value.graph, workflow.graph);
      if (changes.length) {
        const message = [
          '模块公开端口将发生变化：',
          ...changes.map((change) => '· ' + change),
          '',
          references.length
            ? '当前引用：' + references.map(referenceLabel).join('；')
            : '当前没有被工作流引用。',
          '保存后新拖入的实例使用新端口，已有组合副本和连线保持不变。',
          '仍要保存吗？',
        ].join('\n');
        if (!confirm(message)) throw Error('已取消保存，模块图未修改。');
      }
      const saved = await projects.saveModule(projectId, source.id, {
        value: moduleValue(workflow),
        expectedVersion,
      });
      return workflowResource(saved);
    },
    copy: async (workflow) => {
      checkModuleEndpoints(workflow.graph);
      const saved = await projects.createModule(projectId, {
        value: moduleValue(workflow),
        id: nextCopyId(),
      });
      return workflowResource(saved);
    },
    reload: async () => {
      const fresh = await projects.module(projectId, source.id);
      setSource(fresh);
      setDescription(fresh.value.description ?? '');
      setKey((value) => value + 1);
    },
    saved: (resource, kind) => {
      const message =
        kind === 'copy'
          ? `已复制模块“${resource.value.name}”。`
          : `已保存模块“${resource.value.name}”的当前定义。`;
      onClose();
      notify(message);
      void onSaved().catch(() => undefined);
    },
  };

  return (
    <section className="studio-workspace module-editor" aria-label={templatePreview ? '预览工作流模板' : readOnly ? '只读预览模块' : '编辑模块'} hidden={!active}>
      <div className="studio-actionbar">
        <button className="proj-btn" disabled={busy} onClick={() => canLeave() && onClose()}>
          <Icon name="chevron-left" size={14} /> {templatePreview ? '工作流模板库' : '模块库'}
        </button>
        <label className="module-editor-name">
          <Icon name="boxes" size={15} />
          <input
            aria-label={templatePreview ? '模板名称' : '模块名称'}
            placeholder="模块名称"
            value={state?.draft.name ?? source.value.name}
            disabled={busy || readOnly}
            onChange={(event) => actions?.rename(event.target.value)}
          />
          {dirty && <span className="studio-dirty-dot" aria-label="有未保存的更改" />}
        </label>
        {!templatePreview && <input
          className="module-editor-description"
          aria-label="模块说明"
          placeholder={readOnly ? '暂无说明' : '添加模块说明'}
          value={description}
          disabled={busy || readOnly}
          onChange={(event) => setDescription(event.target.value)}
        />}
        {readOnly ? <span className="proj-badge">只读预览</span> : (
          <div className="studio-actions">
            <button className="proj-btn" disabled={busy || !state?.canUndo} aria-label="撤销"
              title="撤销（Ctrl / ⌘ + Z）" onClick={() => actions?.undo()}>
              <Icon name="arrow-counterclockwise" size={14} />
            </button>
            <button className="proj-btn" disabled={busy || !state?.canRedo} aria-label="重做"
              title="重做（Ctrl / ⌘ + Shift + Z）" onClick={() => actions?.redo()}>
              <Icon name="arrow-clockwise" size={14} />
            </button>
            <button className="proj-btn" disabled={busy} onClick={() => state && exportGraphJson(state.draft)}>
              导出 JSON
            </button>
            <button className="proj-btn" disabled={busy} onClick={() => void actions?.save('check')}>
              校验
            </button>
            <button className="proj-btn" disabled={busy} onClick={() => actions?.openCopy()}>
              <Icon name="copy" size={13} /> 另存副本
            </button>
            <button className="proj-btn primary" disabled={busy} onClick={() => void actions?.save('save')}>
              <Icon name="check-lg" size={13} /> 保存
            </button>
          </div>
        )}
      </div>
      <div className="studio-canvas-area" data-editor-pane="module-editor">
        <div className="studio-tab-pane main">
          <Editor
            key={key}
            initial={workflowResource(source)}
            catalog={catalog}
            types={types}
            project={projectApi}
            pane="module-editor"
            active={active}
            visible={active}
            locked={readOnly}
            embedded
            onState={updateState}
            bindActions={setActions}
            onOpenNodes={() => {
              setTab('nodes');
              setCollapsed(false);
              requestAnimationFrame(() => panel.current?.querySelector('input')?.focus());
            }}
          />
        </div>
        <ModuleCardPanel
          panelRef={panel}
          projectId={projectId}
          catalog={catalog}
          types={types}
          state={state}
          actions={actions}
          locked={busy || readOnly}
          tab={tab}
          collapsed={collapsed}
          onTab={setTab}
          onCollapse={() => setCollapsed(true)}
        />
        {collapsed && (
          <button className="studio-card-restore" aria-label="展开右侧卡片" onClick={() => setCollapsed(false)}>
            <Icon name="chevron-left" size={14} /> 卡片
          </button>
        )}
      </div>
    </section>
  );
}
