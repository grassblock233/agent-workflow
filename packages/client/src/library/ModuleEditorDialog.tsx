import { useRef, useState, type RefObject } from 'react';
import type { Catalog, ProjectModule, Resource, Workflow } from '@weave/core/public';
import type { LibraryReference } from '../api/library';
import type { ContextResource } from '../api/projects';
import { projects } from '../api/projects';
import type { NodeCatalog } from '../api/index';
import { useModalDialog } from '../projects/useModalDialog';
import Editor, { type EditorProject } from '../workflow/Editor';
import { blankModuleGraph, modulePortChanges } from '../workflow/moduleLogic';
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

export default function ModuleEditorDialog({
  trigger,
  projectId,
  module,
  catalog,
  types,
  contexts,
  references,
  onClose,
  onSaved,
}: {
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  module: Resource<ProjectModule>;
  catalog?: Catalog;
  types?: NodeCatalog;
  contexts?: readonly ContextResource[];
  references?: LibraryReference[];
  onClose: () => void;
  onSaved: (message: string) => Promise<void> | void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [source, setSource] = useState(module);
  const [description, setDescription] = useState(module.value.description ?? '');
  const [key, setKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });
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
      await projects.validate(projectId, graph);
    },
    save: async (workflow, expectedVersion) => {
      const changes = modulePortChanges(source.value.graph, workflow.graph);
      if (changes.length) {
        const referenced = references ?? [];
        const message = [
          '模块公开端口将发生变化：',
          ...changes.map((change) => '· ' + change),
          '',
          referenced.length
            ? '当前引用：' + referenced.map(referenceLabel).join('；')
            : '当前没有被工作流引用。',
          '固定旧版本的模块节点与调用仍解析旧版本；使用“跟随最新”或新版本的引用可能需要修复端口与连线。',
          `保存将创建新版本 v${expectedVersion + 1}。仍要保存吗？`,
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
          : `已保存模块“${resource.value.name}”的 v${resource.version}。`;
      void Promise.resolve(onSaved(message))
        .catch(() => undefined)
        .finally(() => close());
    },
  };
  return (
    <dialog
      ref={dialog}
      className="proj-dialog module-editor-dialog"
      aria-labelledby="module-editor-title"
      onCancel={onCancel}
    >
      <div className="module-editor-shell">
        <header className="proj-dialog-head">
          <h2 id="module-editor-title">编辑模块 · {source.value.name || source.id}</h2>
          <p>模块图编辑会创建新的模块版本；名称在工具栏中修改，保存后模块库与工作流节点端口会刷新。</p>
        </header>
        <div className="module-editor-meta">
          <label className="proj-field">
            <span className="proj-label">模块说明</span>
            <input
              aria-label="模块说明"
              value={description}
              disabled={busy}
              autoComplete="off"
              placeholder="这个模块做什么，以及对外公开哪些输入输出"
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
        </div>
        <div className="module-editor-canvas">
          <Editor
            key={key}
            initial={workflowResource(source)}
            catalog={catalog!}
            types={types!}
            contexts={contexts}
            project={projectApi}
            done={requestClose}
            onState={(state) => setBusy(state.busy)}
          />
        </div>
      </div>
    </dialog>
  );
}
