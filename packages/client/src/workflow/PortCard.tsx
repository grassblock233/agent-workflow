import { NodeActionToolbar, type NodeActions } from './CanvasActions';
import {
  Handle,
  Position,
  useUpdateNodeInternals,
  type NodeProps,
} from '@xyflow/react';
import { useEffect, useRef } from 'react';
import { cn } from 'cn';
import { Badge } from '@/components/ui/badge';
import type { Shape, Ports, Kind, MemoryPoolView } from '@weave/contracts';
import { memoryAccess, type MemoryConfig } from '@weave/workflow/graph';
import { memoryAccessLabel, memoryHandle, memoryHandleFor } from './graph';
import NodeStatusBadge from './NodeStatusBadge';
import { nodeKindIcon } from './NodeCardParts';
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

function portType(type: string) {
  return String(type).replace(/\?$/, '');
}

export function portColor(type: string) {
  switch (portType(type)) {
    case 'String':
      return 'var(--primary)';
    case 'Number':
      return 'var(--port-number)';
    case 'Boolean':
      return 'var(--warning)';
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

/**
 * 节点卡片。`node-card` 根元素与端口 Handle 是 React Flow 的测量边界：
 * 宽度保持 252px，端口 Handle 仍在带 `relative` 的 `.port` 行内以 `-12px` 定位，
 * 因此 `useCanvasGeometry`、连线端点与 e2e 的 `data-handleid` 坐标保持稳定。
 */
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
    compatible,
    activeInput,
    activeOutput,
    disabled,
    multi,
    memoryConfig,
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
  const KindIcon = nodeKindIcon(kind);
  const title = (
    <span className="node-kind flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-xs">
      <KindIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
      {name === label ? categories[kind] : label}
    </span>
  );
  function handles(ports: Ports, input: boolean) {
    return (
      <div className={cn('ports flex flex-col gap-1.5', !input && 'text-right')}>
        {Object.entries(ports ?? {}).map(([k, t]) => (
          <div className="port relative min-w-0 text-xs" key={k} title={k + ' · ' + String(t)}>
            <Handle
              type={input ? 'target' : 'source'}
              position={input ? Position.Left : Position.Right}
              id={k}
              data-port-type={portType(t)}
              className={
                'data-port' +
                ((input && compatible?.includes(k)) || (input ? activeInput : activeOutput) === k
                  ? ' compatible'
                  : '')
              }
            />
            <b className="block truncate font-medium">
              {(data as Card).labels?.[input ? 'inputs' : 'outputs']?.[k] || k}
            </b>
            <small className="block truncate text-muted-foreground">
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
      className={cn(
        'node-card',
        selected && 'selected',
        disabled && 'disabled',
        overlay?.waiting && 'is-waiting',
      )}
      data-status={overlay?.status}
    >
      {selected && !multi && actions && (
        <NodeActionToolbar id={id} actions={actions} />
      )}
      {dependenciesOnly && (
        <>
          <Handle type="source" position={Position.Right} id="$return" className="control-port" />
          <Handle type="target" position={Position.Right} id="$return" className="control-port" />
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
      {disabled && <Badge variant="warning" className="node-disabled mt-1">已禁用</Badge>}
      {overlay?.reason && !overlay.waiting && (
        <small
          className="node-status-detail block max-w-full truncate text-xs text-muted-foreground"
          title={overlay.reason}
        >
          {overlay.reason}
        </small>
      )}
      {!dependenciesOnly && (
        <div className="port-grid mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-border pt-2">
          {handles(shape.inputs, true)}
          {handles(shape.outputs, false)}
        </div>
      )}
      {!dependenciesOnly && kind === 'agent' && (data as Card).memoryAllowed && (
        <div className="mt-2 flex flex-col gap-1.5">
          <div className="port relative min-w-0 text-xs">
            <Handle type="target" position={Position.Left} id={memoryHandle} className="data-port" />
            <small className="block truncate text-muted-foreground">记忆</small>
          </div>
        </div>
      )}
      {kind === 'memory' && (
        <div className="mt-2 flex flex-col gap-1.5">
          {memoryConfig && (
            <small className="block text-xs text-muted-foreground">
              上限 {memoryConfig.maxEntries} 条 · {memoryConfig.maxChars} 字
            </small>
          )}
          {memoryAccess.map((access) => (
            <div className="port relative min-w-0 text-xs" key={access}>
              <small className="block truncate text-muted-foreground">{memoryAccessLabel[access]}</small>
              <Handle
                type="source"
                position={Position.Right}
                id={memoryHandleFor(access)}
                className="data-port"
              />
            </div>
          ))}
        </div>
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
