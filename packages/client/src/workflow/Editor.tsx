import { useEffect, useRef, useState } from 'react';
import type {
  Catalog,
  Workflow,
  Node,
  Edge,
  Graph,
  Resource,
  NodeType,
  Values,
} from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import NewWorkflowDialog from '../projects/NewWorkflowDialog';
import { describeValidation } from './validation';
import Canvas, { type CanvasMemory } from './Canvas';
import {
  from,
  to,
  binaryNode,
  validateTextLinks,
  checkEdge,
  checkReplacement,
  reconnectEdge,
  layerLayout,
  copyNodes,
  draftForAddition,
  nextNodePosition,
  pasteNodes,
  removeNodes,
  place,
  ports,
  subgraph,
  titleFor,
  nextMemoryName,
  type Selection,
} from './graph';
import { hasTextPorts, validateMemoryEdge } from '@weave/workflow/graph';
import { wrapSelection, removePort } from './composite';
import { useEditorHistory } from './useEditorHistory';
import { LinkForm } from './LinkForm';
import { Properties } from './Properties';
import { TextEdgeEditor } from './TextEdgeEditor';
import EdgeEditor from './EdgeEditor';
import Icon from '../primitives/Icon';
import type { NodeOverlay } from './nodeStatus';

export const blank = (): Graph => ({
  nodes: [
    { id: 'in', type: 'input', label: '用户输入', config: { value: '' } },
    { id: 'out', type: 'end', config: { inputs: [{ id: 'task', label: '正文' }] } },
  ],
  edges: [{ id: 'body', kind: 'data', from: ['in', 'value'], to: ['out', 'task'] }],
});
export type EditorProject = {
  saveModule?: (value: Workflow) => Promise<void>;
  validate: (graph: Graph) => Promise<void>;
  save: (value: Workflow, expectedVersion: number) => Promise<Resource<Workflow>>;
  copy: (value: Workflow) => Promise<Resource<Workflow>>;
  reload: () => Promise<void>;
  saved: (resource: Resource<Workflow>, kind: 'save' | 'copy') => void;
};
export type EditorActions = {
  openCopy: () => void;
  save: (action: 'check' | 'save') => Promise<boolean>;
  locate: (message: string) => void;
  undo: () => void;
  redo: () => void;
  cut: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  discard: () => void;
  addNode: (index: number, position?: { x: number; y: number }) => void;
  updateNode: (node: Node) => void;
  removeSelected: () => void;
  duplicateSelected: () => void;
  addLink: () => void;
  wrapSelected: () => void;
  saveInstance: () => void;
  deletePort: (id: string, target?: string) => void;
  rename: (name: string) => void;
  enter: (id: string) => void;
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
// Project workflow files only store name, graph and layout; builtIn belongs to the legacy library.
function projectWorkflow(value: Workflow): Workflow {
  return {
    name: value.name,
    graph: value.graph,
    ...(value.layout != null ? { layout: value.layout } : {}),
  };
}
function newNode(t: NodeType, c: Catalog): Node {
  const type = t.type;
  const builtinBase = [
    'input',
    'file',
    'directory',
    'text',
    'template',
    'result',
    'concat',
    'extract',
    'branch',
    'merge',
    'wait',
    'loop',
    'question',
    'confirm',
    'note',
    'memory',
  ].includes(type);
  const config: Values = builtinBase && t.defaults
    ? structuredClone(t.defaults)
    : String(type) === 'call'
      ? { workflowId: '' }
      : type === 'agent'
      ? {
          definition: { name: '分析员', systemPrompt: '根据输入给出分析结论。' },
          model: c.models[0]?.id,
          tools: [],
        }
      : type === 'tool'
        ? { name: t.name, inputs: {}, arguments: {} }
        : type === 'module'
          ? { name: t.name, ...t.defaults }
          : type === 'subgraph'
            ? { graph: blank() }
            : type === 'condition'
              ? { inputs: { value: 'Boolean' }, predicate: { op: 'eq', input: 'value', value: true } }
              : type === 'start'
                ? { outputs: { task: 'String' } }
                : { inputs: { text: 'String' } };
  return { id: type + '-' + crypto.randomUUID().slice(0, 6), type, label: titleFor(t), config };
}
export default function Editor({
  initial,
  catalog,
  types,
  done,
  project,
  embedded,
  visible = true,
  active = true,
  pane,
  onState,
  bindActions,
  locked = false,
  statusOverlay,
  onEnterNode,
}: {
  initial: Resource<Workflow>;
  catalog: Catalog;
  types: NodeCatalog;
  done?: () => void;
  project: EditorProject;
  embedded?: boolean;
  visible?: boolean;
  active?: boolean;
  pane?: string;
  onState?: (state: EditorState) => void;
  bindActions?: (actions: EditorActions | undefined) => void;
  /** Locked while starting/running/paused/cancelling: all edit mutations and shortcuts are disabled. */
  locked?: boolean;
  /** Previous-round statuses projected onto the editable draft after a run ends. */
  statusOverlay?: Map<string, NodeOverlay>;
  /** Decide what a double-click on a module-like node opens (current definition vs last frame). */
  onEnterNode?: (
    nodeId: string,
    kind: 'subgraph' | 'module' | 'call',
    enterDraft: () => void,
  ) => void;
}) {
  const { draft, commit, path, navigate, selection, select, travel, reset: resetDraft, canUndo, canRedo } =
    useEditorHistory(initial.value);
  const selected = selection.at(-1);
  const views = useRef(new Map<string, CanvasMemory>());
  const clipboard = useRef<Selection>(undefined);
  const pasteOffset = useRef(0);
  const search = useRef<HTMLInputElement>(null);
  const insertion = useRef<{ x: number; y: number }>(undefined);
  const [edge, setEdge] = useState<number>();
  const [pendingLink,setPendingLink] = useState<Edge>();
  const [edgeEdit, setEdgeEdit] = useState<{ index: number; mode: 'edit' | 'reconnect' }>();
  const [error, problem] = useState(''),
    [notice, info] = useState<string | { toast: string }>(''),
    [conflict, setConflict] = useState(''),
    [query, filter] = useState(''),
    [panel, show] = useState<'add' | 'link' | 'edit'>('add');
  const [copyOpen, setCopyOpen] = useState(false);
  const [moduleCopy, setModuleCopy] = useState<Workflow>();
  const [clipboardVersion, setClipboardVersion] = useState(0);
  const [busy, pending] = useState(false);
  useEffect(() => {
    if (typeof notice === 'string') return;
    const timer = window.setTimeout(() => info(''), 2500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const validation = /^root[ /]/.test(error) ? describeValidation(error, draft.graph) : undefined;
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
  const blocked = () => locked || busy;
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
      remove();
    },
    copy: () => {
      if (blocked() || !selection.length) return;
      copy();
      info('已复制 ' + selection.length + ' 个节点，可在当前工作流中粘贴');
    },
    paste: () => {
      if (!blocked()) paste();
    },
    selectAll: () => select(subgraph(draft, path).nodes.map((node) => node.id)),
    discard: () => {
      if (blocked()) return;
      resetDraft();
      setConflict('');
      problem('');
      info('');
      setClipboardVersion((value) => value + 1);
    },
    addNode: (index, position) => {
      if (!blocked()) add(index, position);
    },
    updateNode: (value) => {
      if (!blocked())
        update((v) => {
          const index = v.nodes.findIndex((n) => n.id === value.id);
          if (index >= 0) v.nodes[index] = value;
        });
    },
    removeSelected: () => {
      if (!blocked()) remove();
    },
    duplicateSelected: () => {
      if (blocked()) return;
      copy();
      paste();
    },
    addLink: () => setPendingLink({kind:'data',from:[selected ?? '', ''],to:['','']}),
    wrapSelected,
    deletePort,
    saveInstance: () => {
      if (blocked() || !node || node.config.kind !== 'composite' || !project.saveModule) return;
      const prefix = layoutKey(node.id) + '/';
      const layout = Object.fromEntries(Object.entries(draft.layout ?? {})
        .filter(([key]) => key.startsWith(prefix)).map(([key, pos]) => [key.slice(prefix.length), pos]));
      setModuleCopy(structuredClone({ name: node.label || '组合模块', graph: node.config.graph as Graph, layout }));
    },
    rename: (name) => {
      if (!blocked()) set({ ...draft, name });
    },
    enter: (id) => enter(id),
    select: (id) => choose(id),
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
      updateNode: (value) => actionsRef.current!.updateNode(value),
      removeSelected: () => actionsRef.current!.removeSelected(),
      duplicateSelected: () => actionsRef.current!.duplicateSelected(),
      addLink: () => actionsRef.current!.addLink(),
      wrapSelected: () => actionsRef.current!.wrapSelected(),
      saveInstance: () => actionsRef.current!.saveInstance(),
      deletePort: (id, target) => actionsRef.current!.deletePort(id, target),
      rename: (name) => actionsRef.current!.rename(name),
      enter: (id) => actionsRef.current!.enter(id),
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
    navigate(ids);
    choose(target?.id);
  }
  function update(change: (graph: Graph) => void) {
    const next = structuredClone(draft);
    change(nested(next));
    set(next);
  }
  function reset() {
    setEdge(undefined);
    problem('');
    info('');
    insertion.current = undefined;
  }
  function set(next: Workflow) {
    if (hasTextPorts(next.graph)) {
      for (const edge of nested(next).edges) edge.id ??= crypto.randomUUID();
    }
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
  function enter(id: string) {
    navigate([...path, id]);
    choose();
    reset();
  }
  function enterFromCanvas(id: string) {
    const target = g.nodes.find((item) => item.id === id);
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
  const latest = useRef({ draft, path, locked });
  function deletePort(id: string, target?: string) {
    if (blocked() || !node) return;
    try {
      const result = removePort(draft, path, node.id, id, target);
      if (result.effects.length && !confirm([target ? '以下连线将改接' : '以下连线将断开', ...result.effects].join(String.fromCharCode(10)))) return;
      set(result.draft);
    } catch (error) {
      problem((error as Error).message);
    }
  }
  latest.current = { draft, path, locked };
  async function wrapSelected() {
    if (blocked()) return;
    pending(true);
    try {
      const result = wrapSelection(draft, path, selection, types);
      await project.validate(result.draft.graph);
      if (latest.current.draft !== draft || latest.current.path !== path || latest.current.locked) return;
      const preview = [
        '将 ' + selection.length + ' 个节点封装为组合模块？',
        '输入（' + result.inputs.length + '）' + result.inputs.map(p => p.label).join('、'),
        '输出（' + result.outputs.length + '）' + result.outputs.map(p => p.label).join('、'),
        '外部写入等下游操作会等模块成功后再执行。模块失败时不会执行这些操作。',
      ];
      if (!confirm(preview.join(String.fromCharCode(10)))) return;
      set(result.draft);
      choose(result.id);
    } catch (error) {
      problem((error as Error).message);
    } finally {
      pending(false);
    }
  }
  function addMenu(pos?: { x: number; y: number }) {
    choose();
    filter('');
    insertion.current = pos;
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
    const next = draftForAddition(draft, path, types);
    pasteOffset.current += 40;
    chooseMany(pasteNodes(next, path, clipboard.current, pasteOffset.current));
    set(next);
  }
  function remove() {
    if (edge !== undefined) {
      update((v) => v.edges.splice(edge, 1));
      return;
    }
    if (!selection.length) return;
    const affected = g.edges.filter((e) => selection.includes(from(e)) || selection.includes(to(e)));
    if (
      affected.length &&
      !confirm('以下连线会被移除\n' + affected.map((e) => from(e) + ' → ' + to(e)).join('\n'))
    )
      return;
    const next = structuredClone(draft);
    removeNodes(next, path, selection);
    set(next);
    choose();
  }
  function duplicateNodeById(id: string) {
    const picked = copyNodes(draft, path, [id], place(g, types, false));
    const next = draftForAddition(draft, path, types);
    pasteOffset.current += 40;
    const ids = pasteNodes(next, path, picked, pasteOffset.current);
    set(next);
    chooseMany(ids);
  }
  function removeNodeById(id: string) {
    const affected = g.edges.filter((e) => from(e) === id || to(e) === id);
    if (
      affected.length &&
      !confirm('以下连线会被移除\n' + affected.map((e) => from(e) + ' → ' + to(e)).join('\n'))
    )
      return;
    const next = structuredClone(draft);
    removeNodes(next, path, [id]);
    set(next);
    if (selected === id) choose();
  }
  function toggleDisabled(id: string) {
    update((v) => {
      const target = v.nodes.find((n) => n.id === id);
      if (target)
        target.config = { ...target.config, disabled: target.config.disabled !== true };
    });
  }
  function insertNodeOnEdge(index: number) {
    const current = g.edges[index];
    if (!current) return;
    if (current.kind === 'feedback' || current.kind === 'memory') {
      problem('此连线不支持插入节点，请先断开后重新连接。');
      return;
    }
    const next = draftForAddition(draft, path, types);
    const graph = nested(next);
    const targetEdge = current;
    const a = from(targetEdge),
      b = to(targetEdge);
    const first = graph.nodes.find((n) => n.id === a);
    const type = targetEdge.kind === 'data' ? ports(first!, types).outputs[targetEdge.from[1]] : undefined;
    const nodeId = 'wait-' + crypto.randomUUID().slice(0, 8);
    graph.nodes.push({
      id: nodeId,
      type: 'wait',
      label: '中转',
      config: hasTextPorts(g) ? {inputs:[{id:'value',label:'正文',required:!!type}]} : type ? { inputs: { value: type } } : {},
    });
    const sourcePos = next.layout[layoutKey(a)];
    const targetPos = next.layout[layoutKey(b)];
    next.layout[layoutKey(nodeId)] = {
      x: (sourcePos.x + targetPos.x) / 2,
      y: (sourcePos.y + targetPos.y) / 2 + 40,
    };
    const condition =
      targetEdge.when !== undefined
        ? { when: targetEdge.when }
        : 'case' in targetEdge && targetEdge.case !== undefined
          ? { case: targetEdge.case }
          : {};
    if (targetEdge.kind === 'data') {
      graph.edges.splice(
        index,
        1,
        { kind: 'data', from: targetEdge.from, to: [nodeId, 'value'], ...condition },
        { kind: 'data', from: [nodeId, 'value'], to: targetEdge.to },
      );
    } else {
      graph.edges.splice(
        index,
        1,
        { ...targetEdge, to: nodeId },
        { kind: 'control', from: nodeId, to: targetEdge.to },
      );
    }
    if (hasTextPorts(g)) {
      for (const e of graph.edges) e.id ??= crypto.randomUUID();
      try { validateTextLinks(graph, types); } catch (error) { problem((error as Error).message); return; }
    }
    set(next);
    setEdge(undefined);
    choose(nodeId);
  }
  function replaceEdge(index: number, value: Edge) {
    checkReplacement(g, index, value, types);
    applyEdge(index, value);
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
    setEdgeEdit(undefined);
    setEdge(undefined);
  }
  function edgeAction(action: 'edit' | 'reconnect' | 'insert' | 'remove', index: number) {
    if (action === 'insert') {
      insertNodeOnEdge(index);
      return;
    }
    if (action === 'remove') {
      removeEdgeAt(index);
      return;
    }
    if (g.edges[index]?.kind === 'memory') {
      problem('可以拖动记忆连线的端点调整连接或访问权。');
      return;
    }
    choose();
    setEdge(index);
    setEdgeEdit({ index, mode: action });
  }
  function nodeAction(
    action: 'edit' | 'duplicate' | 'remove' | 'toggleDisabled',
    id: string,
  ) {
    if (action === 'edit') choose(id);
    else if (action === 'duplicate') duplicateNodeById(id);
    else if (action === 'remove') removeNodeById(id);
    else toggleDisabled(id);
  }
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        active === false ||
        busy ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        (event.target as HTMLElement).closest('input,textarea,select,[contenteditable],dialog')
      )
        return;
      const key = event.key.toLowerCase();
      if (locked) {
        // Locking keeps selection and subgraph navigation available but blocks every edit key.
        if (key === 'escape') choose();
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        if (key === 'z' || key === 'y') restore(event.shiftKey || key === 'y');
        else if (key === 'c' && selection.length && !window.getSelection()?.toString()) {
          copy();
          info('已复制 ' + selection.length + ' 个节点，可在当前工作流中粘贴');
        } else if (key === 'v' && clipboard.current) paste();
        else return;
      } else if (key === 'delete' || key === 'backspace') remove();
      else if (key === 'escape') choose();
      else return;
      event.preventDefault();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  function instantiate(type: NodeType) {
    const n = newNode(type, catalog);
    if (!hasTextPorts(g)) return n;
    if (n.type === 'start') n.config={outputs:[]};
    if (n.type === 'end') n.config={inputs:[]};
    if(n.type==='agent'&&type.defaults?.mode){
      n.config=structuredClone(type.defaults);
      if(n.config.mode==='summary')n.config.ownerNodeId=g.nodes.find(node=>node.config.mode==='supervisor')?.id??'';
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
      if (resource?.value.graph && hasTextPorts(resource.value.graph)) {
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
    const next = draftForAddition(draft, path, types);
    install(next, n);
    next.layout[layoutKey(n.id)] = position ?? nextNodePosition(g, layerLayout(next.layout, path), types);
    set(next);
    choose(n.id);
  }
  function addConnected(
    index: number,
    position: { x: number; y: number },
    source: { node: string; port: string; control: boolean },
    targetPort?: string,
  ) {
    const type = types.nodes[index];
    if (!type) return;
    if (!source.control && !targetPort) return;
    const n = instantiate(type);
    const edge: Edge = source.control
      ? { kind: 'control', from: source.node, to: n.id }
      : { kind: 'data', from: [source.node, source.port], to: [n.id, targetPort!] };
    try {
      checkEdge({ nodes: [...g.nodes, n], edges: g.edges }, edge, types);
    } catch (error) {
      problem((error as Error).message);
      return;
    }
    const next = draftForAddition(draft, path, types);
    const graph = nested(next);
    install(next, n);
    graph.edges.push(edge);
    next.layout[layoutKey(n.id)] = position;
    set(next);
    choose(n.id);
  }
  function link(e: Edge) {
    try {
      if (hasTextPorts(g)) {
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
      // 改接到已占用的数据输入时先移除旧边再整体校验；失败不修改当前图。
      const occupied =
        e.kind === 'data'
          ? g.edges.findIndex(
              (old) =>
                old.kind === 'data' && old.to[0] === e.to[0] && old.to[1] === e.to[1],
            )
          : -1;
      if (occupied >= 0) {
        const candidate = { nodes: g.nodes, edges: g.edges.filter((_, i) => i !== occupied) };
        checkEdge(candidate, e, types);
        update((v) => {
          v.edges.splice(occupied, 1);
          v.edges.push(e);
        });
      } else {
        checkEdge(g, e, types);
        update((v) => v.edges.push(e));
      }
    } catch (err) {
      problem((err as Error).message);
    }
  }
  async function save(action: 'check' | 'save' | { copyName: string }): Promise<boolean> {
    if (locked) return false;
    pending(true);
    problem('');
    info('');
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
        info({ toast: '定义校验通过' });
        return true;
      }
      // 工程保存使用 draft 校验，允许暂缺必填输入和未完成连线；运行前再严格校验。
      if (action === 'save') {
        const saved = await project.save(projectWorkflow(draft), initial.version);
        project.saved(saved, 'save');
        info({ toast: '画布已保存' });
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
    if (!confirm('重新载入会放弃本地未保存的更改，继续？')) return;
    pending(true);
    problem('');
    info('');
    try {
      await project.reload();
    } catch (e) {
      problem((e as Error).message);
    } finally {
      pending(false);
    }
  }
  const exportJson = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' }));
    a.download = draft.name + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <>
      {moduleCopy && project.saveModule && (
        <NewWorkflowDialog mode="module" defaultName={moduleCopy.name}
          onClose={() => setModuleCopy(undefined)}
          onSubmitName={name => project.saveModule!({ ...moduleCopy, name })} />
      )}
      {copyOpen && (
        <NewWorkflowDialog
          mode="copy"
          defaultName={draft.name + ' 副本'}
          onClose={() => setCopyOpen(false)}
          onSubmitName={async (name) => {
            await save({ copyName: name });
          }}
        />
      )}
      {!embedded && (
      <div className="toolbar">
        {done && (
          <button
            onClick={() => {
              if (!dirty || confirm('放弃未保存的更改并离开？')) done();
            }}
          >
            返回
          </button>
        )}
        <input
          aria-label="工作流名称"
          value={draft.name}
          onChange={(e) => set({ ...draft, name: e.target.value })}
        />
        <button
          title="撤销（Ctrl / ⌘ + Z）"
          aria-label="撤销"
          disabled={!canUndo || busy}
          onClick={() => restore(false)}
        >
          <Icon name="arrow-counterclockwise" size={15} />
        </button>
        <button
          title="重做（Ctrl / ⌘ + Shift + Z）"
          aria-label="重做"
          disabled={!canRedo || busy}
          onClick={() => restore(true)}
        >
          <Icon name="arrow-clockwise" size={15} />
        </button>
        <button onClick={() => addMenu()}>添加节点</button>
        <button onClick={() => show('link')}>连线</button>
        <button onClick={exportJson}>导出 JSON</button>
        <button onClick={() => void save('check')}>校验</button>
        <button disabled={busy} onClick={() => setCopyOpen(true)}>
          另存副本
        </button>
        <button className="primary" disabled={busy} onClick={() => void save('save')}>
          保存
        </button>
      </div>
      )}
      {!!path.length && (
        <div className="toolbar">
          {[
            draft.name,
            ...path.map(
              (id, i) => subgraph(draft, path.slice(0, i)).nodes.find((n) => n.id === id)?.label || id,
            ),
          ].map((name, i) => (
            <button
              key={i}
              onClick={() => {
                navigate(path.slice(0, i));
                choose();
              }}
            >
              {name} /
            </button>
          ))}
        </div>
      )}
      {error && (
        <p className="notice" role="alert">
          {validation ?? error} {validation && <button onClick={() => locate(error)}>定位问题</button>}
        </p>
      )}
      {conflict && (
        <div className="notice editor-conflict" role="alert">
          <span>{conflict}</span>
          <span className="row">
            <button disabled={busy} onClick={() => void reload()}>
              重新载入
            </button>
            <button disabled={busy} onClick={() => setCopyOpen(true)}>
              另存为副本
            </button>
            <button disabled={busy} onClick={() => setConflict('')}>
              关闭
            </button>
          </span>
        </div>
      )}
      {typeof notice !== 'string' ? (
        <div className="canvas-success-toast" role="status">
          <Icon name="check-lg" size={16} />
          {notice.toast}
        </div>
      ) : notice && (
        <p className="notice editor-notice">
          <span role="status">{notice}</span>
          <button type="button" className="editor-notice-close" aria-label="关闭提示" onClick={() => info('')}>
            <Icon name="x-lg" size={11} />
          </button>
        </p>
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
        onReconnect={(index, connection) => {
          try {
            applyEdge(index, reconnectEdge(g, index, connection, types));
          } catch (error) {
            problem((error as Error).message);
          }
        }}
        onNodeAction={nodeAction}
        onEdgeAction={edgeAction}
        candidate={type=>{
          if(['start','call','memory','note'].includes(type.type))return;
          if(hasTextPorts(g)&&(!['end','agent','condition','merge','wait','template','concat','tool','question','confirm'].includes(type.type)
             && !(type.type==='module'&&type.defaults?.kind)))return;
          if(type.type==='end'&&g.nodes.some(n=>n.type==='end'))return;
          return instantiate(type);
        }}
        onConnectCreate={addConnected}
        visible={visible}
        readOnly={locked}
        statusByNode={statusOverlay}
      >
        {!embedded && (
        <>
        {panel === 'add' ? (
          <div className="stack">
            <h3>添加节点</h3>
            <input
              ref={search}
              aria-label="搜索节点"
              type="search"
              placeholder="搜索节点"
              value={query}
              onChange={(e) => filter(e.target.value)}
            />
            <small>拖入画布或点击添加。按住 Shift 框选，Ctrl / ⌘ 点选多个节点。</small>
            {types.nodes.map(
              (t, i) =>
                (titleFor(t) + ' ' + t.name + ' ' + t.type).toLowerCase().includes(query.toLowerCase()) && (
                  <button
                    key={i}
                    className="palette"
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData('application/weave', String(i))}
                    onClick={() => add(i, insertion.current)}
                  >
                    {titleFor(t)}
                    <small>{t.type}</small>
                  </button>
                ),
            )}
          </div>
        ) : panel === 'link' ? (
          <div className="stack">
            <h3>连接端口</h3>
            <LinkForm types={types} graph={g} add={link} />
          </div>
        ) : (
          node && (node.type !== 'memory' || selection.length > 1) && (
            <div className="stack" key={node.id}>
              {selection.length > 1 ? (
                <h3>已选 {selection.length} 个节点</h3>
              ) : (
                <>
                  <h3>节点属性</h3>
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
                    change={(value) =>
                      update((v) => (v.nodes[v.nodes.findIndex((n) => n.id === node.id)] = value))
                    }
                  />
                </>
              )}
              <div className="row">
                <button
                  onClick={() => {
                    copy();
                    paste();
                  }}
                >
                  复制节点
                </button>
                {hasTextPorts(g) && <button disabled={blocked()} onClick={wrapSelected}>封装为组合模块</button>}
                <button className="danger" onClick={remove}>
                  删除节点
                </button>
              </div>
            </div>
          )
        )}
        <h4>连线 · {g.edges.length}</h4>
        {g.edges.map((e, i) => (
          <div className={edge === i ? 'connection picked' : 'connection'} key={i}>
            <small>
              {e.kind === 'data'
                ? e.from.join('.') + ' → ' + e.to.join('.')
                : e.from + ' → ' + e.to + ' · ' + e.kind}
            </small>
            <button aria-label={'移除连线 ' + (i + 1)} onClick={() => update((v) => v.edges.splice(i, 1))}>
              移除
            </button>
          </div>
        ))}
        </>
        )}
      </Canvas>
      {hasTextPorts(g) && (pendingLink || edgeEdit) && <TextEdgeEditor graph={g} types={types}
        index={edgeEdit?.index ?? -1} edge={pendingLink ?? g.edges[edgeEdit!.index]}
        onClose={()=>{setPendingLink(undefined);setEdgeEdit(undefined)}}
        remove={edgeEdit ? ()=>removeEdgeAt(edgeEdit.index) : undefined}
        save={value=>edgeEdit ? applyEdge(edgeEdit.index,value) : update(v=>v.edges.push(value))} />}
      {!hasTextPorts(g) && edgeEdit && g.edges[edgeEdit.index] && (
        <EdgeEditor
          key={edgeEdit.index + ':' + edgeEdit.mode}
          graph={g}
          types={types}
          edge={g.edges[edgeEdit.index]}
          mode={edgeEdit.mode}
          onClose={() => setEdgeEdit(undefined)}
          onDelete={() => removeEdgeAt(edgeEdit.index)}
          onSave={(value) => replaceEdge(edgeEdit.index, value)}
        />
      )}
    </>
  );
}
