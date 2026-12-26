import { notifyError, notifySuccess } from '../lib/notify';
import { useEffect, useRef, useState } from 'react';
import { cn } from 'cn';
import {
  DownloadIcon,
  PlusIcon,
  Redo2Icon,
  SearchIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button-group';
import { FieldDescription } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from '@/components/ui/item';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import type {
  Catalog,
  Workflow,
  Node,
  Edge,
  Graph,
  Resource,
  NodeType,
} from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import NewWorkflowDialog from '../projects/NewWorkflowDialog';
import { describeEditorError } from './validation';
import Canvas, { type CanvasMemory, type CanvasProps } from './Canvas';
import {
  from,
  to,
  binaryNode,
  checkEdge,
  reconnectEdge,
  layerLayout,
  copyNodes,
  draftForEdit,
  preservePositions,
  nextNodePosition,
  pasteNodes,
  removeNodes,
  place,
  subgraph,
  titleFor,
  nextMemoryName,
  type Selection,
} from './graph';
import { validateMemoryEdge } from '@weave/workflow/graph';
import { removePort } from './composite';
import { paletteKind } from './teamNodes';
import { useEditorHistory } from './useEditorHistory';
import { Properties, PropertyHeading } from './Properties';
import { TextEdgeEditor } from './TextEdgeEditor';
import type { NodeOverlay } from './nodeStatus';

export const blank = (): Graph => ({
  nodes: [
    { id: 'in', type: 'input', label: '用户输入', config: { value: '' } },
    { id: 'out', type: 'end', config: { inputs: [{ id: 'task', label: '正文' }] } },
  ],
  edges: [{ id: 'body', kind: 'data', from: ['in', 'value'], to: ['out', 'task'] }],
});
export type EditorProject = {
  validate: (graph: Graph) => Promise<void>;
  save: (value: Workflow, expectedVersion: number) => Promise<Resource<Workflow>>;
  copy: (value: Workflow) => Promise<Resource<Workflow>>;
  reload: () => Promise<void>;
  saved: (resource: Resource<Workflow>, kind: 'save' | 'copy') => void;
};
export type EditorActions = {
  openCopy: () => void;
  save: (action: 'check' | 'save' | 'launch') => Promise<boolean>;
  locate: (message: string) => void;
  undo: () => void;
  redo: () => void;
  cut: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  discard: () => void;
  addNode: (index: number, position?: { x: number; y: number }) => void;
  updateNode: (node: Node, edges?: Edge[]) => void;
  removeSelected: () => void;
  duplicateSelected: () => void;
  addLink: () => void;
  deletePort: (id: string, target?: string) => void;
  rename: (name: string) => void;
  enter: (id: string) => void;
  /** Navigate to an existing draft path (used by team-view breadcrumbs to restore an ancestor). */
  navigate: (path: string[]) => void;
  /** Select one node (or clear the selection) without changing the current subgraph path. */
  select: (id?: string) => void;
};
export type EditorState = {
  validation?: string;
  draft: Workflow;
  graph: Graph;
  selected?: string;
  node?: Node;
  selection: string[];
  path: string[];
  canUndo: boolean;
  canRedo: boolean;
  dirty: boolean;
  busy: boolean;
  clipboardReady: boolean;
};
type ConfirmRequest = { message: string; destructive?: boolean; resolve: (confirmed: boolean) => void };
// Project workflow files only store name, graph and layout; builtIn belongs to the legacy library.
function projectWorkflow(value: Workflow): Workflow {
  return {
    name: value.name,
    graph: value.graph,
    ...(value.layout != null ? { layout: value.layout } : {}),
  };
}
export function exportGraphJson(draft: Workflow) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' }));
  a.download = draft.name + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export default function Editor({
  initial,
  catalog,
  types,
  done,
  project,
  embedded,
  onOpenNodes,
  visible = true,
  active = true,
  pane,
  onState,
  bindActions,
  locked = false, projection, navigation, allowLaunch,
  statusOverlay,
  onEnterNode,
}: {
  initial: Resource<Workflow>;
  catalog: Catalog;
  types: NodeCatalog;
  done?: () => void;
  project: EditorProject;
  embedded?: boolean;
  onOpenNodes?: () => void;
  visible?: boolean;
  active?: boolean;
  pane?: string;
  onState?: (state: EditorState) => void;
  bindActions?: (actions: EditorActions | undefined) => void;
  /** Locked while starting/running/paused/cancelling: all edit mutations and shortcuts are disabled. */
  locked?: boolean;
  allowLaunch?: boolean;
  projection?: Partial<CanvasProps>;
  navigation?: React.ReactNode;
  /** Previous-round statuses projected onto the editable draft after a run ends. */
  statusOverlay?: Map<string, NodeOverlay>;
  /** Decide what a double-click on a module-like node opens (current definition vs last frame). */
  onEnterNode?: (
    nodeId: string,
    kind: 'subgraph' | 'module' | 'call' | 'supervisor',
    enterDraft: () => void,
  ) => void;
}) {
  const { draft, commit, path, navigate, selection, select, travel, reset: resetDraft, canUndo, canRedo } =
    useEditorHistory(initial.value);
  const pathSelection = useRef(new Map<string, string[]>());
  const selected = selection.at(-1);
  const views = useRef(new Map<string, CanvasMemory>());
  const clipboard = useRef<Selection>(undefined);
  const pasteOffset = useRef(0);
  const search = useRef<HTMLInputElement>(null);
  const insertion = useRef<{ x: number; y: number }>(undefined);
  const [edge, setEdge] = useState<number>();
  const [pendingLink,setPendingLink] = useState<Edge>();
  const [validation, setValidation] = useState<string>(),
    [conflict, setConflict] = useState(''),
    [query, filter] = useState(''),
    [panel, show] = useState<'add' | 'link' | 'edit'>('add');
  const [copyOpen, setCopyOpen] = useState(false);
  const [clipboardVersion, setClipboardVersion] = useState(0);
  const [busy, pending] = useState(false);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest>();
  const confirmRef = useRef<ConfirmRequest | undefined>(undefined);
  const notify = notifySuccess;
  const report = notifyError;
  const dismiss = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => dismiss.current?.(), [active]);
  /**
   * 替代浏览器原生 confirm()：保留原确认文案与“取消不产生副作用、确认后执行原动作”语义。
   * 由受控 AlertDialog 承担遮罩、Esc 取消与焦点归还。
   */
  function confirmAction(message: string, options?: { destructive?: boolean }): Promise<boolean> {
    return new Promise((resolve) => {
      const request: ConfirmRequest = { message, destructive: options?.destructive, resolve };
      confirmRef.current = request;
      setConfirmRequest(request);
    });
  }
  function settleConfirm(confirmed: boolean) {
    const request = confirmRef.current;
    confirmRef.current = undefined;
    setConfirmRequest(undefined);
    request?.resolve(confirmed);
  }
  function problem(message: string) {
    dismiss.current?.();
    dismiss.current = undefined;
    const detail = message ? describeEditorError(message, draft.graph) : undefined;
    const canLocate = /^root[ /]/.test(message);
    setValidation(canLocate ? detail : undefined);
    if (detail) dismiss.current = report(detail, canLocate ? () => locate(message) : undefined);
  }
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial.value);
  const stateRef = useRef(onState);
  stateRef.current = onState;
  useEffect(() => {
    const graph = subgraph(draft, path);
    stateRef.current?.({
      validation,
      draft,
      graph,
      selected,
      node: graph.nodes.find((n) => n.id === selected),
      selection,
      path,
      canUndo,
      canRedo,
      dirty,
      busy,
      clipboardReady: !!clipboard.current,
    });
  }, [draft, path, selected, selection, canUndo, canRedo, dirty, busy, validation, clipboardVersion]);
  const actionsRef = useRef<EditorActions | undefined>(undefined);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const blocked = () => lockedRef.current || busy;
  actionsRef.current = {
    openCopy: () => {
      if (!blocked()) setCopyOpen(true);
    },
    save: (action) => save(action),
    locate,
    undo: () => {
      if (!blocked()) restore(false);
    },
    redo: () => {
      if (!blocked()) restore(true);
    },
    cut: () => {
      if (blocked() || !selection.length) return;
      copy();
      void remove();
    },
    copy: () => {
      if (blocked() || !selection.length) return;
      copy();
      notify('已复制 ' + selection.length + ' 个节点，可在当前工作流中粘贴');
    },
    paste: () => {
      if (!blocked()) paste();
    },
    selectAll: () => !blocked() && select(subgraph(draft, path).nodes.map((node) => node.id)),
    discard: () => {
      if (blocked()) return;
      resetDraft();
      setConflict('');
      problem('');
      setClipboardVersion((value) => value + 1);
    },
    addNode: (index, position) => {
      if (!blocked()) add(index, position ?? insertion.current);
    },
    updateNode: (value, edges) => {
      if (!blocked())
        update((v) => {
          const index = v.nodes.findIndex((n) => n.id === value.id);
          if (index >= 0) { v.nodes[index] = value; if(edges) v.edges=edges; }
        });
    },
    removeSelected: () => {
      if (!blocked()) void remove();
    },
    duplicateSelected: () => {
      if (blocked()) return;
      copy();
      paste();
    },
    addLink: () => !blocked() && setPendingLink({kind:'data',from:[selected ?? '', ''],to:['','']}),
    deletePort,
    rename: (name) => {
      if (!blocked()) set({ ...draft, name });
    },
    enter: (id) => { if(!blocked()) enter(id); },
    // Path navigation is read-only and must also work while the team view locks editing.
    navigate: (next) => go(next),
    select: (id) => { if(!blocked()) choose(id); },
  };
  useEffect(() => {
    if (!bindActions) return;
    const stable: EditorActions = {
      openCopy: () => actionsRef.current!.openCopy(),
      save: (action) => actionsRef.current!.save(action),
      locate: (message) => actionsRef.current!.locate(message),
      undo: () => actionsRef.current!.undo(),
      redo: () => actionsRef.current!.redo(),
      cut: () => actionsRef.current!.cut(),
      copy: () => actionsRef.current!.copy(),
      paste: () => actionsRef.current!.paste(),
      selectAll: () => actionsRef.current!.selectAll(),
      discard: () => actionsRef.current!.discard(),
      addNode: (index, position) => actionsRef.current!.addNode(index, position),
      updateNode: (value, edges) => actionsRef.current!.updateNode(value, edges),
      removeSelected: () => actionsRef.current!.removeSelected(),
      duplicateSelected: () => actionsRef.current!.duplicateSelected(),
      addLink: () => actionsRef.current!.addLink(),
      deletePort: (id, target) => actionsRef.current!.deletePort(id, target),
      rename: (name) => actionsRef.current!.rename(name),
      enter: (id) => actionsRef.current!.enter(id),
      navigate: (next) => actionsRef.current!.navigate(next),
      select: (id) => actionsRef.current!.select(id),
    };
    bindActions(stable);
    return () => bindActions(undefined);
  }, [bindActions]);
  useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [dirty]);
  const nested = (w: Workflow) => subgraph(w, path);
  const g = nested(draft),
    node = g.nodes.find((n) => n.id === selected);
  const layoutKey = (id: string) => [...path, id].join('/');
  function locate(message: string) {
    if(blocked())return;
    const [root, ...tokens] = message.split(' ');
    const ids = root.split('/').slice(1);
    let graph = draft.graph;
    for (const id of ids) {
      const child = graph.nodes.find((n) => n.id === id && (n.type === 'subgraph' || n.config.kind === 'composite'));
      if (!child) return;
      graph = child.config.graph as Graph;
    }
    const target = graph.nodes.find((n) =>
      tokens.some((t) => t === n.id || t.startsWith(n.id + '.') || t.startsWith('["' + n.id + '",')),
    );
    rememberPathSelection();
    navigate(ids);
    choose(target?.id);
  }
  function update(change: (graph: Graph) => void) {
    if(lockedRef.current)return;
    const next = draftForEdit(draft, path, types);
    change(nested(next));
    set(next);
  }
  function reset() {
    setEdge(undefined);
    problem('');
    insertion.current = undefined;
  }
  function set(next: Workflow) {
    if(lockedRef.current)return;
    for (const edge of nested(next).edges) edge.id ??= crypto.randomUUID();
    commit(next);
    reset();
  }
  function chooseMany(ids: string[]) {
    setEdge(undefined);
    select(ids);
    if (!(ids.length === 1 && g.nodes.some((node) => node.id === ids[0] && node.type === 'memory')))
      show(ids.length ? 'edit' : 'add');
    insertion.current = undefined;
  }
  function choose(id?: string) {
    chooseMany(id ? [id] : []);
  }
  function rememberPathSelection(ids = selection) {
    pathSelection.current.set(JSON.stringify(path), ids);
  }
  function restorePathSelection(next: string[]) {
    const target = subgraph(draft, next);
    const remembered = pathSelection.current.get(JSON.stringify(next)) ?? [];
    return remembered.filter((id) => target.nodes.some((node) => node.id === id));
  }
  function go(next: string[], fromSelection?: string[]) {
    if (JSON.stringify(next) === JSON.stringify(path)) return;
    try {
      subgraph(draft, next);
    } catch {
      return;
    }
    rememberPathSelection(fromSelection);
    navigate(next);
    chooseMany(restorePathSelection(next));
    reset();
  }
  function enter(id: string) {
    go([...path, id], [...new Set([id, ...selection])]);
  }
  function enterFromCanvas(id: string) {
    const target = g.nodes.find((item) => item.id === id);
    if (target?.type === 'agent' && target.config?.mode === 'supervisor') {
      if (onEnterNode) onEnterNode(id, 'supervisor', () => enter(id));
      return;
    }
    if (target?.type === 'module' && target.config.kind === 'composite') return enter(id);
    if (target?.config.kind==='atomic') return choose(id);
    const enterDraft = () => enter(id);
    if (target && target.type !== 'subgraph' && String(target.type) !== 'module' && String(target.type) !== 'call')
      return;
    if (onEnterNode)
      onEnterNode(
        id,
        target?.type === 'subgraph' ? 'subgraph' : String(target?.type) === 'call' ? 'call' : 'module',
        enterDraft,
      );
    else if (target?.type === 'subgraph') enterDraft();
  }
  async function deletePort(id: string, target?: string) {
    if (blocked() || !node) return;
    try {
      const result = removePort(draft, path, node.id, id, target);
      if (
        result.effects.length &&
        !(await confirmAction(
          [target ? '以下连线将改接' : '以下连线将断开', ...result.effects].join(String.fromCharCode(10)),
          { destructive: true },
        ))
      )
        return;
      const layout = result.draft.layout ??= {};
      preservePositions(g, path, types, layout);
      if (path.length && (node.type === 'start' || node.type === 'end')) {
        const parent = path.slice(0, -1);
        preservePositions(subgraph(draft, parent), parent, types, layout);
      }
      set(result.draft);
    } catch (error) {
      problem((error as Error).message);
    }
  }
  function addMenu(pos?: { x: number; y: number }) {
    choose();
    filter('');
    insertion.current = pos;
    onOpenNodes?.();
    requestAnimationFrame(() => search.current?.focus());
  }
  function restore(redo: boolean) {
    const entry = travel(redo);
    if (!entry) return;
    show(entry.selection.length ? 'edit' : 'add');
    reset();
  }
  function copy() {
    clipboard.current = copyNodes(draft, path, selection, place(g, types, false));
    pasteOffset.current = 0;
    setClipboardVersion((value) => value + 1);
  }
  function paste() {
    if (!clipboard.current) return;
    const next = draftForEdit(draft, path, types);
    pasteOffset.current += 40;
    chooseMany(pasteNodes(next, path, clipboard.current, pasteOffset.current));
    set(next);
  }
  async function remove() {
    if (edge !== undefined) {
      update((v) => v.edges.splice(edge, 1));
      return;
    }
    if (!selection.length) return;
    const affected = g.edges.filter((e) => selection.includes(from(e)) || selection.includes(to(e)));
    if (
      affected.length &&
      !(await confirmAction(
        '以下连线会被移除\n' + affected.map((e) => from(e) + ' → ' + to(e)).join('\n'),
        { destructive: true },
      ))
    )
      return;
    const next = draftForEdit(draft, path, types);
    removeNodes(next, path, selection);
    set(next);
    choose();
  }
  function duplicateNodeById(id: string) {
    const picked = copyNodes(draft, path, [id], place(g, types, false));
    const next = draftForEdit(draft, path, types);
    pasteOffset.current += 40;
    const ids = pasteNodes(next, path, picked, pasteOffset.current);
    set(next);
    chooseMany(ids);
  }
  async function removeNodeById(id: string) {
    const affected = g.edges.filter((e) => from(e) === id || to(e) === id);
    if (
      affected.length &&
      !(await confirmAction(
        '以下连线会被移除\n' + affected.map((e) => from(e) + ' → ' + to(e)).join('\n'),
        { destructive: true },
      ))
    )
      return;
    const next = draftForEdit(draft, path, types);
    removeNodes(next, path, [id]);
    set(next);
    if (selected === id) choose();
  }
  function applyEdge(index: number, value: Edge) {
    if (JSON.stringify(g.edges[index]) === JSON.stringify(value)) return;
    update((v) => {
      v.edges[index] = value;
    });
    setEdge(undefined);
  }
  function removeEdgeAt(index: number) {
    update((v) => v.edges.splice(index, 1));
    setEdge(undefined);
  }
  function nodeAction(action: 'duplicate' | 'remove', id: string) {
    if (action === 'duplicate') duplicateNodeById(id);
    else void removeNodeById(id);
  }
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        active === false ||
        busy ||
        confirmRequest ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        (event.target as HTMLElement).closest(
          'input,textarea,select,[contenteditable],dialog,[role="dialog"],[role="alertdialog"],[role="listbox"],[role="option"],[role="menu"],[role="combobox"]',
        )
      )
        return;
      const key = event.key.toLowerCase();
      if (locked) return;
      if (event.ctrlKey || event.metaKey) {
        if (key === 'z' || key === 'y') restore(event.shiftKey || key === 'y');
        else if (key === 'c' && selection.length && !window.getSelection()?.toString()) {
          copy();
          notify('已复制 ' + selection.length + ' 个节点，可在当前工作流中粘贴');
        } else if (key === 'v' && clipboard.current) paste();
        else return;
      } else if (key === 'delete' || key === 'backspace') void remove();
      else if (key === 'escape') choose();
      else return;
      event.preventDefault();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  function instantiate(type: NodeType) {
    const n: Node = {
      id: type.type + '-' + crypto.randomUUID().slice(0, 8),
      type: type.type,
      label: titleFor(type),
      config: structuredClone(type.defaults ?? {}),
    };
    if (n.type === 'start') n.config={outputs:[]};
    if (n.type === 'end') n.config={inputs:[]};
    if(n.type==='agent'&&type.defaults?.mode){
      n.config=structuredClone(type.defaults);
      return n;
    }
    if (n.type === 'agent' && type.name !== 'judge') n.config={
      mode:'normal', definition:{name:'普通 Agent',systemPrompt:'根据输入材料完成任务，直接给出完整正文。'},
      inputs:[{id:'task',label:'任务材料'}],
    };
    if (n.type === 'condition' || (n.type === 'agent' && type.name==='judge')) {
      const inputs=[{id:'value',label:'判断材料'}];
      n.config=n.type==='condition'?{inputs,passThrough:'value',predicate:{input:'value',op:'nonempty'}}:{mode:'judge',inputs,passThrough:'value',question:'材料是否符合要求？',retries:1};
      n.label=n.type==='condition'?'条件判断':'判断 Agent';
    }
    if (n.type === 'merge'||n.type==='wait') n.config={inputs:['a','b'].map(id=>({id,label:id,required:n.type==='wait'}))};
    if (n.type === 'input') n.config = { value: '' };
    if (n.type === 'template') n.config = { template: '{{value}}' };
    if (n.type === 'concat') n.config = { inputs: ['a','b'].map(id => ({id,label:id})), separator: '' };
    if (n.type === 'tool') n.config = { name: type.name, params: type.name==='write_file'?{path:{source:'literal',value:''},content:{source:'edge'}}:{} };
    if (n.type === 'module' && type.defaults?.kind) {
      n.config=structuredClone(type.defaults);
      return n;
    }
    if (n.type === 'module') {
      const resource = types.projectModules?.find(row => row.id === type.name);
      if (resource?.value.graph) {
        n.config = { kind: 'composite', sourceId: resource.id, graph: structuredClone(resource.value.graph) };
      }
    }
    return n;
  }
  function install(next: Workflow, n: Node) {
    nested(next).nodes.push(n);
    if (n.config.kind !== 'composite') return;
    const resource = types.projectModules?.find(row => row.id === n.config.sourceId);
    for (const [key, point] of Object.entries(resource?.value.layout ?? {}))
      (next.layout ??= {})[layoutKey(n.id) + '/' + key] = { ...point };
  }
  function add(index: number, position?: { x: number; y: number }) {
    const n = instantiate(types.nodes[index]);
    if (n.type === 'memory') n.config.name = nextMemoryName(g.nodes);
    const next = draftForEdit(draft, path, types);
    install(next, n);
    next.layout[layoutKey(n.id)] = position ?? nextNodePosition(g, layerLayout(next.layout, path), types);
    set(next);
    choose(n.id);
  }
  function link(e: Edge) {
    try {
      {
        const src=g.nodes.find(n=>n.id===from(e));
        if (src && binaryNode(src)) {
          if (e.kind==='control') return setPendingLink(e);
          if (e.kind==='data') {
            const ancestors=new Set([src.id]);
            for(const id of ancestors) for(const edge of g.edges) if(edge.kind!=='feedback' && to(edge)===id) ancestors.add(from(edge));
            if(ancestors.has(to(e))) return setPendingLink({...e,kind:'feedback',limit:3} as unknown as Edge);
          }
        }
        checkEdge(g,e,types);
        update(v=>v.edges.push(e));
        return;
      }
    } catch (err) {
      problem((err as Error).message);
    }
  }
  async function save(action: 'check' | 'save' | 'launch' | { copyName: string }): Promise<boolean> {
    if (lockedRef.current && !(action==='launch'&&allowLaunch)) return false;
    if(action==='launch')action='save';
    pending(true);
    problem('');
    if (typeof action === 'string') setConflict('');
    try {
      const fieldError = pane
        ? document.querySelector(
            '[data-editor-pane="' + CSS.escape(pane) + '"] .code-field + [role=alert]',
          )
        : document.querySelector('.code-field + [role=alert]');
      if (fieldError) throw Error('请先修正配置格式。');
      if (action === 'check') {
        await project.validate(draft.graph);
        notify('定义校验通过');
        return true;
      }
      // 工程保存使用 draft 校验，允许暂缺必填输入和未完成连线；运行前再严格校验。
      if (action === 'save') {
        const saved = await project.save(projectWorkflow(draft), initial.version);
        project.saved(saved, 'save');
        return true;
      }
      const saved = await project.copy(projectWorkflow({ ...draft, name: action.copyName }));
      project.saved(saved, 'copy');
      return true;
    } catch (e) {
      if (typeof action !== 'string') throw e;
      const failure = e as Error & { code?: string };
      if (failure.code === 'VERSION_CONFLICT') {
        setConflict('工作流已在其他窗口修改。请重新载入或另存为副本。');
        return false;
      }
      problem(failure.message);
      return false;
    } finally {
      pending(false);
    }
  }
  async function reload() {
    if (!(await confirmAction('重新载入会放弃本地未保存的更改，继续？', { destructive: true }))) return;
    pending(true);
    problem('');
    try {
      await project.reload();
    } catch (e) {
      problem((e as Error).message);
    } finally {
      pending(false);
    }
  }
  async function leave() {
    if (dirty && !(await confirmAction('放弃未保存的更改并离开？', { destructive: true }))) return;
    done?.();
  }
  const crumbs = [
    draft.name,
    ...path.map(
      (id, i) => subgraph(draft, path.slice(0, i)).nodes.find((n) => n.id === id)?.label || id,
    ),
  ];
  return (
    <>
      {!locked && copyOpen && (
        <NewWorkflowDialog
          mode="copy"
          onSubmitError={(error) => problem((error as Error).message)}
          defaultName={draft.name + ' 副本'}
          onClose={() => setCopyOpen(false)}
          onSubmitName={async (name) => {
            await save({ copyName: name });
          }}
        />
      )}
      {!embedded && (
      <div className="toolbar flex flex-wrap items-center gap-2 border-b border-border px-5 py-2">
        {done && (
          <Button type="button" variant="outline" size="sm" onClick={() => void leave()}>
            返回
          </Button>
        )}
        <Input
          aria-label="工作流名称"
          className="w-52"
          value={draft.name}
          onChange={(e) => set({ ...draft, name: e.target.value })}
        />
        <ButtonGroup>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  title="撤销（Ctrl / ⌘ + Z）"
                  aria-label="撤销"
                  disabled={!canUndo || busy}
                  onClick={() => restore(false)}
                />
              }
            >
              <Undo2Icon />
            </TooltipTrigger>
            <TooltipContent>撤销（Ctrl / ⌘ + Z）</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  title="重做（Ctrl / ⌘ + Shift + Z）"
                  aria-label="重做"
                  disabled={!canRedo || busy}
                  onClick={() => restore(true)}
                />
              }
            >
              <Redo2Icon />
            </TooltipTrigger>
            <TooltipContent>重做（Ctrl / ⌘ + Shift + Z）</TooltipContent>
          </Tooltip>
        </ButtonGroup>
        <Button type="button" variant="outline" size="sm" onClick={() => addMenu()}>
          <PlusIcon data-icon="inline-start" />
          添加节点
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => show('link')}>
          连线
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => exportGraphJson(draft)}
        >
          <DownloadIcon data-icon="inline-start" />
          导出 JSON
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => void save('check')}>
          校验
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setCopyOpen(true)}>
          另存副本
        </Button>
        <Button type="button" size="sm" disabled={busy} onClick={() => void save('save')}>
          保存
        </Button>
      </div>
      )}
      {navigation}
      {!projection && !!path.length && (
        <Breadcrumb className="canvas-bar run-breadcrumb" aria-label="编辑子图路径">
          <BreadcrumbList className="gap-1 text-xs">
            {crumbs.map((name, i) => (
              <BreadcrumbItem key={i}>
                {i === path.length ? (
                  <BreadcrumbPage
                    title={name}
                    className="pointer-events-auto inline-flex min-h-7 max-w-[18em] items-center truncate rounded-xl border border-border bg-card px-2.5 text-sm font-normal text-foreground shadow-sm"
                  >
                    {name}
                  </BreadcrumbPage>
                ) : (
                  <>
                    <BreadcrumbLink
                      render={
                        <button
                          type="button"
                          title={name}
                          className="pointer-events-auto inline-flex min-h-7 max-w-[18em] items-center truncate rounded-xl border border-border bg-card px-2.5 text-sm text-foreground shadow-sm hover:bg-muted"
                          onClick={() => {
                            go(path.slice(0, i));
                          }}
                        />
                      }
                    >
                      {name}
                    </BreadcrumbLink>
                    <BreadcrumbSeparator />
                  </>
                )}
              </BreadcrumbItem>
            ))}
          </BreadcrumbList>
        </Breadcrumb>
      )}
      {!locked && conflict && (
        <Alert
          variant="destructive"
          className="flex w-auto max-w-full flex-wrap items-start justify-start gap-x-2 gap-y-1.5 *:[svg]:mt-0.5 *:[svg]:translate-y-0"
        >
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 wrap-anywhere">{conflict}</span>
            <span className="row flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void reload()}>
                重新载入
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setCopyOpen(true)}
              >
                另存为副本
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConflict('')}>
                关闭
              </Button>
            </span>
          </AlertDescription>
        </Alert>
      )}
      <Canvas
        key={path.join('/')}
        graph={g}
        layout={layerLayout(draft.layout, path)}
        types={types}
        selected={selected}
        memory={views.current}
        layer={path.join('/')}
        selection={selection}
        onSelection={chooseMany}
        onSearch={addMenu}
        onEnter={enterFromCanvas}
        onMemoryChange={(id, config) =>
          update((graph) => {
            const pool = graph.nodes.find((node) => node.id === id && node.type === 'memory')!;
            pool.config = config;
            graph.edges.forEach((edge, index) => {
              if (edge.kind === 'memory' && from(edge) === id)
                validateMemoryEdge(graph, edge, graph.edges.filter((_, peer) => peer !== index));
            });
          })
        }
        edge={edge}
        onEdge={(i) => {
          choose();
          setEdge(i);
        }}
        onSelect={choose}
        onMove={(layer) =>
          set({
            ...draft,
            layout: {
              ...draft.layout,
              ...Object.fromEntries(Object.entries(layer).map(([id, pos]) => [layoutKey(id), pos])),
            },
          })
        }
        onAdd={add}
        onError={problem}
        onLink={link}
        onParameter={async (source,target) => {
          if (blocked()) return;
          const next = draftForEdit(draft, path, types);
          const graph = nested(next);
          const tool = graph.nodes.find(n => n.id===target[0] && n.type==='tool');
          if (!tool) return;
          const params = tool.config.params as Record<string,{source:string;value?:unknown}>;
          const previous = params[target[1]];
          if (previous?.source==='literal' && previous.value!=='' &&
              !(await confirmAction('将 '+target[1]+' 的固定值替换为连线？', { destructive: true }))) return;
          params[target[1]] = {source:'edge'};
          const edge:Edge={kind:'data',from:source,to:target};
          try { checkEdge(graph, edge, types); }
          catch (e) { problem((e as Error).message); return; }
          graph.edges.push(edge);
          set(next);
        }}
        onReconnect={(index, connection) => {
          try {
            applyEdge(index, reconnectEdge(g, index, connection, types));
          } catch (error) {
            problem((error as Error).message);
          }
        }}
        onNodeAction={nodeAction}
        onDisconnect={removeEdgeAt}
        visible={visible}
        readOnly={locked}
        statusByNode={statusOverlay}
        {...projection}
      >
        {!embedded && (
        <>
        {panel === 'add' ? (
          <div className="stack flex flex-col gap-3">
            <h3 className="m-0 text-sm font-semibold">添加节点</h3>
            <InputGroup>
              <InputGroupAddon align="inline-start">
                <SearchIcon aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                ref={search}
                aria-label="搜索节点"
                type="search"
                placeholder="搜索节点"
                value={query}
                onChange={(e) => filter(e.target.value)}
              />
            </InputGroup>
            <FieldDescription>拖入画布或点击添加。按住 Shift 框选，Ctrl / ⌘ 点选多个节点。</FieldDescription>
            <ItemGroup className="gap-1">
              {types.nodes.map(
                (t, i) =>
                  (titleFor(t) + ' ' + t.name + ' ' + paletteKind(t)).toLowerCase().includes(query.toLowerCase()) && (
                    <Item
                      key={i}
                      variant="interactive"
                      size="xs"
                      render={<button type="button" />}
                      className="palette w-full text-left"
                      draggable
                      onDragStart={(e) => e.dataTransfer.setData('application/weave', String(i))}
                      onClick={() => add(i, insertion.current)}
                    >
                      <ItemContent>
                        <ItemTitle>{titleFor(t)}</ItemTitle>
                        <ItemDescription>{paletteKind(t)}</ItemDescription>
                      </ItemContent>
                    </Item>
                  ),
              )}
            </ItemGroup>
          </div>
        ) : panel === 'link' ? (
          <div className="stack flex flex-col gap-3">
            <h3 className="m-0 text-sm font-semibold">连接端口</h3>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => setPendingLink({ kind: 'data', from: ['', ''], to: ['', ''] })}
            >
              <PlusIcon data-icon="inline-start" />
              添加连线
            </Button>
          </div>
        ) : (
          node && (node.type !== 'memory' || selection.length > 1) && (
            <div className="stack flex flex-col gap-3" key={node.id}>
              {selection.length > 1 ? (
                <h3 className="m-0 text-sm font-semibold">已选 {selection.length} 个节点</h3>
              ) : (
                <>
                  <PropertyHeading id={node.id} />
                  <Properties
                    node={node}
                    nodes={g.nodes}
                    deletePort={deletePort}
                    types={types}
                    catalog={catalog}
                    connected={Object.fromEntries(
                      g.edges
                        .filter((e) => e.kind === 'data' && e.to[0] === node.id)
                        .map((e) => [e.to[1], true]),
                    )}
                    enter={() => enter(node.id)}
                    edges={g.edges}
                    change={(value, edges) => actionsRef.current!.updateNode(value, edges)}
                  />
                </>
              )}
              <div className="row property-actions flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    copy();
                    paste();
                  }}
                >
                  复制节点
                </Button>
                <Button type="button" variant="destructive" size="sm" onClick={() => void remove()}>
                  删除节点
                </Button>
              </div>
            </div>
          )
        )}
        <h4 className="mt-2 mb-1 text-sm font-medium">连线 · {g.edges.length}</h4>
        <ItemGroup className="gap-0">
          {g.edges.map((e, i) => (
            <Item
              key={i}
              size="xs"
              className={cn(
                'connection flex-nowrap justify-between gap-2 rounded-none border-b border-border/60 px-0',
                edge === i && 'picked bg-muted',
              )}
            >
              <ItemContent className="min-w-0">
                <ItemDescription className="min-w-0 truncate text-xs text-muted-foreground">
                  {e.kind === 'data'
                    ? e.from.join('.') + ' → ' + e.to.join('.')
                    : e.from + ' → ' + e.to + ' · ' + e.kind}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-label={'移除连线 ' + (i + 1)}
                  onClick={() => update((v) => v.edges.splice(i, 1))}
                >
                  移除
                </Button>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
        </>
        )}
      </Canvas>
      {!locked && pendingLink && (
        <TextEdgeEditor graph={g} types={types} edge={pendingLink}
          onClose={() => setPendingLink(undefined)}
          save={value => update(v => v.edges.push(value))} />
      )}
      <ConfirmDialog
        open={!!confirmRequest}
        onOpenChange={(open) => {
          if (!open) settleConfirm(false);
        }}
        title="确认操作"
        description={
          <span className="block whitespace-pre-line">{confirmRequest?.message}</span>
        }
        confirmLabel="确认"
        cancelLabel="取消"
        destructive={confirmRequest?.destructive}
        onConfirm={() => settleConfirm(true)}
      />
    </>
  );
}
