import { notifySuccess } from '../lib/notify';
import { useRef, useState, useImperativeHandle, type Ref } from 'react';
import type { Catalog, ProjectModule, Resource, Workflow } from '@weave/contracts';
import {
  BoxesIcon,
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  Redo2Icon,
  Undo2Icon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { ShortcutHint } from '@/components/patterns/shortcut-hint';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import type { LibraryReference } from '../api/library';
import { projects } from '../api/projects';
import type { NodeCatalog } from '../api/index';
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
  /** 请求离开：干净时立即执行 `onLeave`；有未保存更改时先确认，确认后再执行。 */
  requestLeave: (onLeave: () => void) => void;
};

type PortConfirm = { changes: string[]; references: string[] };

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
  const notify = notifySuccess;
  const [source, setSource] = useState(module);
  const [description, setDescription] = useState(module.value.description ?? '');
  const [key, setKey] = useState(0);
  const [state, setState] = useState<EditorState>();
  const [actions, setActions] = useState<EditorActions>();
  const [tab, setTab] = useState<CardTab>('nodes');
  const [collapsed, setCollapsed] = useState(true);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [portConfirm, setPortConfirm] = useState<PortConfirm>();
  const leaveAction = useRef<(() => void) | null>(null);
  const portResolver = useRef<((confirmed: boolean) => void) | null>(null);
  const panel = useRef<HTMLElement>(null);
  const busy = !actions || !state || state.busy;
  const dirty = state?.dirty || description !== (source.value.description ?? '');

  function requestLeave(onLeave: () => void) {
    if (busy) return;
    if (!dirty) {
      onLeave();
      return;
    }
    leaveAction.current = onLeave;
    setLeaveOpen(true);
  }

  function canLeave() {
    if (busy) return false;
    if (!dirty) return true;
    // 兼容同步调用的外部入口（关闭标签/关闭工程）：先弹出确认并阻止调用方继续，
    // 确认后执行离开动作；需要恢复原动作的调用方应改用 requestLeave。
    leaveAction.current = onClose;
    setLeaveOpen(true);
    return false;
  }

  function settleLeave(confirmed: boolean) {
    const action = leaveAction.current;
    leaveAction.current = null;
    setLeaveOpen(false);
    if (confirmed) action?.();
  }

  function settlePortConfirm(confirmed: boolean) {
    const resolve = portResolver.current;
    portResolver.current = null;
    setPortConfirm(undefined);
    resolve?.(confirmed);
  }

  useImperativeHandle(editorRef, () => ({
    actions: readOnly ? undefined : actions,
    canLeave,
    requestLeave,
  }));

  function updateState(next: EditorState) {
    setState(next);
    if (next.selected !== state?.selected) {
      setTab(next.node && next.node.type !== 'memory' ? 'properties' : 'nodes');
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
        const confirmed = await new Promise<boolean>((resolve) => {
          portResolver.current = resolve;
          setPortConfirm({ changes, references: references.map(referenceLabel) });
        });
        if (!confirmed) throw Error('已取消保存，模块图未修改。');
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
    <section
      className="studio-workspace module-editor relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background [&[hidden]]:hidden"
      aria-label={templatePreview ? '预览工作流模板' : readOnly ? '只读预览模块' : '编辑模块'}
      hidden={!active}
    >
      <div className="flex flex-none flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b bg-background px-3 py-1.5 sm:px-4">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => requestLeave(onClose)}
        >
          <ChevronLeftIcon data-icon="inline-start" aria-hidden="true" />
          {templatePreview ? '工作流模板库' : '模块库'}
        </Button>
        <div className="flex min-w-0 flex-1 basis-44 items-center gap-1.5">
          <InputGroup className="h-8 min-w-0 flex-1">
            <InputGroupAddon align="inline-start">
              <BoxesIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label={templatePreview ? '模板名称' : '模块名称'}
              placeholder="模块名称"
              value={state?.draft.name ?? source.value.name}
              disabled={busy || readOnly}
              onChange={(event) => actions?.rename(event.target.value)}
            />
          </InputGroup>
          {dirty && (
            <Badge variant="warning" aria-label="有未保存的更改" className="shrink-0">
              未保存
            </Badge>
          )}
        </div>
        {!templatePreview && (
          <Input
            aria-label="模块说明"
            placeholder={readOnly ? '暂无说明' : '添加模块说明'}
            value={description}
            disabled={busy || readOnly}
            onChange={(event) => setDescription(event.target.value)}
            className="min-w-0 flex-[2] basis-48"
          />
        )}
        {readOnly ? (
          <Badge variant="secondary">只读预览</Badge>
        ) : (
          <div className="studio-actions flex flex-wrap items-center gap-1.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={busy || !state?.canUndo}
                    aria-label="撤销"
                    onClick={() => actions?.undo()}
                  />
                }
              >
                <Undo2Icon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>
                撤销 <ShortcutHint mod keys={['Z']} />
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={busy || !state?.canRedo}
                    aria-label="重做"
                    onClick={() => actions?.redo()}
                  />
                }
              >
                <Redo2Icon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>
                重做 <ShortcutHint mod keys={['Shift', 'Z']} />
              </TooltipContent>
            </Tooltip>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => state && exportGraphJson(state.draft)}
            >
              导出 JSON
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void actions?.save('check')}
            >
              校验
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => actions?.openCopy()}
            >
              <CopyIcon data-icon="inline-start" aria-hidden="true" />
              另存副本
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => void actions?.save('save')}
            >
              <CheckIcon data-icon="inline-start" aria-hidden="true" />
              保存
            </Button>
          </div>
        )}
      </div>
      <div
        className="studio-canvas-area relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background isolation-isolate [--studio-card-inset:12px] [--studio-bottom-restore-offset:14px] [--studio-bottom-restore-height:28px] [--studio-bottom-restore-clearance:calc(var(--studio-bottom-restore-offset)+var(--studio-bottom-restore-height)+8px)]"
        data-editor-pane="module-editor"
      >
        <div className="studio-tab-pane main flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden [&[hidden]]:hidden">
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
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="studio-card-restore absolute top-[var(--studio-card-inset)] right-[var(--studio-card-inset)] z-[15] inline-flex h-auto min-h-[30px] items-center gap-1.5 rounded-xl bg-card px-2.5 py-1 text-xs shadow-sm hover:border-primary/40 hover:bg-primary/10 hover:text-primary"
            aria-label="展开右侧卡片"
            onClick={() => setCollapsed(false)}
          >
            <ChevronLeftIcon data-icon="inline-start" aria-hidden="true" />
            卡片
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={leaveOpen}
        onOpenChange={(next) => {
          if (!next) settleLeave(false);
        }}
        title="放弃未保存的模块更改并离开？"
        description="模块图或模块说明尚未保存，离开后将丢失这些更改。"
        confirmLabel="放弃并离开"
        destructive
        busy={busy}
        onConfirm={() => settleLeave(true)}
      />
      <ConfirmDialog
        open={!!portConfirm}
        onOpenChange={(next) => {
          if (!next) settlePortConfirm(false);
        }}
        title="模块公开端口将发生变化"
        description="保存后新拖入的实例使用新端口，已有组合副本和连线保持不变。仍要保存吗？"
        confirmLabel="仍要保存"
        onConfirm={() => settlePortConfirm(true)}
      >
        {portConfirm && (
          <div className="flex flex-col gap-2 text-sm">
            <ul className="flex list-disc flex-col gap-1 pl-5 text-muted-foreground">
              {portConfirm.changes.map((change) => (
                <li key={change} className="wrap-anywhere">
                  {change}
                </li>
              ))}
            </ul>
            <p className="wrap-anywhere text-xs text-muted-foreground">
              {portConfirm.references.length
                ? '当前引用：' + portConfirm.references.join('；')
                : '当前没有被工作流引用。'}
            </p>
          </div>
        )}
      </ConfirmDialog>
    </section>
  );
}
