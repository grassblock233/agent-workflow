import { NodeActionToolbar, type NodeActions } from './CanvasActions';
import {
  Handle,
  Position,
  useUpdateNodeInternals,
  type NodeProps,
} from '@xyflow/react';
import { useEffect, useRef } from 'react';
import Icon from '../primitives/Icon';
import type { Shape, Ports, Kind, MemoryPoolView } from '@weave/contracts';
import { memoryAccess, type MemoryConfig } from '@weave/workflow/graph';
import { memoryAccessLabel, memoryHandle, memoryHandleFor } from './graph';
import NodeStatusBadge from './NodeStatusBadge';
import type { NodeOverlay } from './nodeStatus';

export type Card = {
  memoryAllowed?: boolean;
  id: string;
  round?: number;
  reason?: string;
  name: string;
  kind: Kind;
  shape: Shape;
  dependenciesOnly?: boolean;
  labels?: { inputs: Record<string, string>; outputs: Record<string, string> };
  label: string;
  selected: boolean;
  compatible?: string[];
  activeInput?: string;
  activeOutput?: string;
  disabled?: boolean;
  multi?: boolean;
  memoryConfig?: MemoryConfig;
  memoryView?: MemoryPoolView;
  /** Current-round execution state. Absent when the node has no record in this round. */
  overlay?: NodeOverlay;
  actions?: NodeActions;
};

const categories: Record<string, string> = {
  start: '输入',
  end: '结果',
  module: '业务模块',
  tool: '工具',
  agent: '智能体',
  condition: '分支',
  subgraph: '嵌套工作流',
  constant: '常量',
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
  constant: 'chat-square-text',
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
    dependenciesOnly,
    overlay,
    label,
    selected,
    round,
    reason,
    compatible,
    activeInput,
    activeOutput,
    disabled,
    multi,
    memoryConfig,
    memoryView,
    actions,
  } = data as Card;
  const update = useUpdateNodeInternals();
  const portNames = JSON.stringify([Object.keys(shape.inputs ?? {}), Object.keys(shape.outputs ?? {})]);
  // 撤销会复用节点 ID 和尺寸，但重新挂载的端口仍需测量。
  const previous = useRef<string | undefined>(undefined);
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
            <b>{(data as Card).labels?.[input ? 'inputs' : 'outputs'][k] || k}</b>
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
    <div
      className={
        'node-card ' +
        (selected ? 'selected ' : '') +
        (disabled ? 'disabled ' : '') +
        (overlay?.waiting ? 'is-waiting ' : '')
      }
    >
      {selected && !multi && actions && (
        <NodeActionToolbar id={id} actions={actions} />
      )}
      {dependenciesOnly && (
        <>
          <Handle type="source" position={Position.Right} id="$return-right" className="control-port" />
          <Handle type="target" position={Position.Right} id="$return-right" className="control-port" />
          <Handle type="source" position={Position.Left} id="$return-left" className="control-port" />
          <Handle type="target" position={Position.Left} id="$return-left" className="control-port" />
        </>
      )}
      {kind !== 'start' && kind !== 'memory' && kind !== 'note' && (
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
        <NodeStatusBadge overlay={overlay} />
      </header>
      <strong title={name}>{name}</strong>
      {disabled && <small className="node-disabled">已禁用</small>}
      {overlay?.reason && !overlay.waiting && (
        <small className="node-status-detail" title={overlay.reason}>
          {overlay.reason}
        </small>
      )}
      {!dependenciesOnly && (
        <div className="port-grid">
          {handles(shape.inputs, true)}
          {handles(shape.outputs, false)}
        </div>
      )}
      {!dependenciesOnly && kind === 'agent' && (data as Card).memoryAllowed && (
        <div className="port">
          <Handle type="target" position={Position.Left} id={memoryHandle} className="data-port" />
          <small>记忆</small>
        </div>
      )}
      {kind === 'memory' && (
        <>
          {memoryConfig && (
            <small>
              上限 {memoryConfig.maxEntries} 条 · {memoryConfig.maxChars} 字
            </small>
          )}
          {memoryAccess.map((access) => (
            <div className="port" key={access}>
              <small>{memoryAccessLabel[access]}</small>
              <Handle
                type="source"
                position={Position.Right}
                id={memoryHandleFor(access)}
                className="data-port"
              />
            </div>
          ))}
        </>
      )}
      {kind !== 'end' && kind !== 'memory' && kind !== 'note' && (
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
