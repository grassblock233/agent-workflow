import {
  Handle,
  NodeToolbar,
  Position,
  useInternalNode,
  useStore,
  useUpdateNodeInternals,
  type NodeProps,
} from '@xyflow/react';
import { useEffect, useRef } from 'react';
import Icon from '../primitives/Icon';
import type { Shape, Ports, Kind, MemoryPoolView } from '@weave/core/public';
import { status } from '../api/index';
import type { ContextNodeStats } from '../projects/contextLogic';
import { memoryAccess, type MemoryConfig } from '@weave/workflow/graph';
import { memoryAccessLabel, memoryHandle, memoryHandleFor } from './graph';

export type Card = {
  id: string;
  round?: number;
  reason?: string;
  name: string;
  kind: Kind;
  shape: Shape;
  state?: string;
  label: string;
  selected: boolean;
  compatible?: string[];
  activeInput?: string;
  activeOutput?: string;
  disabled?: boolean;
  multi?: boolean;
  contextStats?: ContextNodeStats;
  memoryConfig?: MemoryConfig;
  memoryView?: MemoryPoolView;
  actions?: {
    edit?: () => void;
    duplicate?: () => void;
    remove?: () => void;
    toggleDisabled?: () => void;
  };
};

const categories: Record<string, string> = {
  start: '输入',
  end: '结果',
  module: '业务模块',
  tool: '工具',
  agent: '智能体',
  condition: '分支',
  subgraph: '嵌套工作流',
  input: '用户输入',
  file: '文件',
  directory: '目录',
  text: '文本',
  template: '模板',
  result: '结果展示',
  concat: '拼接',
  extract: '提取',
  branch: '分支',
  merge: '合并',
  wait: '等待',
  loop: '循环',
  question: '提问',
  confirm: '确认',
  note: '注释',
  context: '上下文池',
  memory: '记忆池',
  call: '流程调用',
};
const icons = {
  start: 'play-fill',
  end: 'stop-fill',
  agent: 'person',
  tool: 'wrench',
  module: 'boxes',
  condition: 'signpost-split',
  subgraph: 'diagram-3',
  input: 'arrow-right',
  file: 'file-earmark-text',
  directory: 'folder2',
  text: 'file-earmark-text',
  template: 'collection',
  result: 'display',
  concat: 'plus-lg',
  extract: 'search',
  branch: 'signpost-split',
  merge: 'arrow-down',
  wait: 'clock-history',
  loop: 'arrow-clockwise',
  question: 'chat-square-text',
  confirm: 'check-lg',
  note: 'chat-square-text',
  context: 'collection',
  memory: 'collection',
  call: 'diagram-3',
} as const;
export function portColor(type: string) {
  switch (String(type).replace(/\?$/, '')) {
    case 'String':
      return 'var(--accent)';
    case 'Number':
      return 'var(--port-number)';
    case 'Boolean':
      return 'var(--amber)';
    case 'JSON':
      return 'var(--port-json)';
    case 'File':
      return 'var(--port-file)';
    case 'Directory':
      return 'var(--port-directory)';
    case 'Model':
    case 'Tool':
    case 'Agent':
    case 'Context':
    case 'ContextRead':
    case 'ContextWrite':
    case 'ContextReadWrite':
    case 'Subgraph':
    case 'GitWorktree':
      return 'var(--port-resource)';
    default:
      return 'var(--port-record)';
  }
}

export function PortCard({ data }: NodeProps) {
  const {
    id,
    name,
    kind,
    shape,
    state,
    label,
    selected,
    round,
    reason,
    compatible,
    activeInput,
    activeOutput,
    disabled,
    multi,
    contextStats,
    memoryConfig,
    memoryView,
    actions,
  } = data as Card;
  const update = useUpdateNodeInternals();
  const internal = useInternalNode(id);
  const transform = useStore((s) => s.transform);
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  const nodeX = (internal?.internals.positionAbsolute.x ?? 0) * transform[2] + transform[0];
  const nodeY = (internal?.internals.positionAbsolute.y ?? 0) * transform[2] + transform[1];
  const nodeW = internal?.measured.width ?? 252;
  const nodeH = internal?.measured.height ?? 130;
  const toolbarPosition = nodeY < 56 && nodeY + nodeH < height - 56 ? Position.Bottom : Position.Top;
  const centerX = nodeX + nodeW / 2;
  const toolbarAlign: 'start' | 'center' | 'end' =
    centerX < 110 ? 'start' : centerX > width - 110 ? 'end' : 'center';
  const portNames = JSON.stringify([Object.keys(shape.inputs ?? {}), Object.keys(shape.outputs ?? {})]);
  const previous = useRef(portNames);
  useEffect(() => {
    if (previous.current !== portNames) update(id);
    previous.current = portNames;
  }, [update, id, portNames]);
  const title = (
    <span className="node-kind">
      <Icon name={icons[kind]} size={14} />
      {name === label ? categories[kind] : label}
    </span>
  );
  if (state)
    return (
      <div className={'node-card compact ' + (selected ? 'selected ' : '') + state}>
        <Handle type="target" position={Position.Top} id="in" />
        <header>
          {title}
          <small>第 {round} 轮</small>
        </header>
        <strong title={name}>{name}</strong>
        {memoryConfig ? (
          <label>
            {memoryView?.count ?? 0}/{memoryConfig.maxEntries} 条 · {memoryView?.chars ?? 0}/{memoryConfig.maxChars} 字
            <progress max={1} value={Math.max(
              (memoryView?.count ?? 0) / memoryConfig.maxEntries,
              (memoryView?.chars ?? 0) / memoryConfig.maxChars,
            )} />
          </label>
        ) : (
          <small title={reason}>
            {state === 'completed' ? '✓' : state === 'failed' ? '⚠' : '●'} {status(state)}
            {reason ? ' · ' + reason : ''}
          </small>
        )}
        <Handle type="source" position={Position.Bottom} id="out" />
      </div>
    );
  function handles(ports: Ports, input: boolean) {
    return (
      <div className="ports">
        {Object.entries(ports ?? {}).map(([k, t]) => (
          <div className="port" key={k} title={k + ' · ' + String(t)}>
            <Handle
              type={input ? 'target' : 'source'}
              position={input ? Position.Left : Position.Right}
              id={k}
              style={{ background: portColor(t) }}
              className={
                'data-port' +
                ((input && compatible?.includes(k)) || (input ? activeInput : activeOutput) === k
                  ? ' compatible'
                  : '')
              }
            />
            <b>{k}</b>
            <small>
              {String(t)}
              {!String(t).endsWith('?') ? ' *' : ''}
            </small>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className={'node-card ' + (selected ? 'selected' : '')}>
      {selected && !multi && actions && (
        <NodeToolbar
          nodeId={id}
          isVisible
          position={toolbarPosition}
          align={toolbarAlign}
          offset={8}
          className="node-toolbar"
        >
          <button
            type="button"
            title="编辑节点属性"
            onClick={(event) => {
              event.stopPropagation();
              actions.edit?.();
            }}
          >
            编辑
          </button>
          <button
            type="button"
            title="复制节点"
            onClick={(event) => {
              event.stopPropagation();
              actions.duplicate?.();
            }}
          >
            复制
          </button>
          {kind !== 'memory' && <button
            type="button"
            title={disabled ? '启用节点' : '禁用后跳过执行'}
            onClick={(event) => {
              event.stopPropagation();
              actions.toggleDisabled?.();
            }}
          >
            {disabled ? '启用' : '禁用'}
          </button>}
          <button
            type="button"
            className="danger"
            title="删除节点"
            onClick={(event) => {
              event.stopPropagation();
              actions.remove?.();
            }}
          >
            删除
          </button>
        </NodeToolbar>
      )}
      {kind !== 'start' && kind !== 'memory' && (
        <Handle
          type="target"
          position={Position.Top}
          id="$control"
          className="control-port"
          title="控制输入"
        />
      )}
      <header>
        {title}
        {kind !== 'memory' && <small>{kind === 'subgraph' ? '双击进入' : '■ 控制'}</small>}
      </header>
      <strong title={name}>{name}</strong>
      {contextStats && (
        <div className="node-context-stats">
          <small>
            {contextStats.scopeLabel} · {contextStats.entries} 条 · {contextStats.chars}/
            {contextStats.capacity} 字
          </small>
          {contextStats.pending && <small className="node-context-pending">未保存到工程</small>}
          {(contextStats.warning || contextStats.over) && (
            <small className="node-context-warning" title={contextStats.warning || '当前内容已超出容量'}>
              ⚠ {contextStats.warning || '超出容量'}
            </small>
          )}
        </div>
      )}
      {disabled && <small className="node-disabled">已禁用</small>}
      <div className="port-grid">
        {handles(shape.inputs, true)}
        {handles(shape.outputs, false)}
      </div>
      {kind === 'agent' && (
        <div className="port">
          <Handle type="target" position={Position.Left} id={memoryHandle} className="data-port" />
          <small>记忆</small>
        </div>
      )}
      {kind === 'memory' && (
        <>
          {memoryConfig && <small>上限 {memoryConfig.maxEntries} 条 · {memoryConfig.maxChars} 字</small>}
          {memoryAccess.map((access) => (
            <div className="port" key={access}>
              <small>{memoryAccessLabel[access]}</small>
              <Handle type="source" position={Position.Right} id={memoryHandleFor(access)} className="data-port" />
            </div>
          ))}
        </>
      )}
      {kind !== 'end' && kind !== 'memory' && (
        <Handle
          type="source"
          position={Position.Bottom}
          id="$control"
          className="control-port"
          title="控制输出"
        />
      )}
    </div>
  );
}
