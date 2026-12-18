import { useRef, useState, type FormEvent } from 'react';
import type { Edge, Graph } from '@weave/core/public';
import type { NodeCatalog } from '../api/index';
import { JsonField } from '../primitives/JsonField';
import { useModalDialog } from '../projects/useModalDialog';
import { ports } from './graph';

type Props = {
  graph: Graph;
  types: NodeCatalog;
  edge: Edge;
  mode: 'edit' | 'reconnect';
  onClose: () => void;
  onDelete: () => void;
  onSave: (edge: Edge) => void;
};

export default function EdgeEditor({ graph, types, edge, mode, onClose, onDelete, onSave }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState<Edge['kind']>(edge.kind);
  const [source, setSource] = useState(
    edge.kind === 'data' ? edge.from[0] : edge.from,
  );
  const [sourcePort, setSourcePort] = useState(edge.kind === 'data' ? edge.from[1] : '');
  const [target, setTarget] = useState(edge.kind === 'data' ? edge.to[0] : edge.to);
  const [targetPort, setTargetPort] = useState(edge.kind === 'data' ? edge.to[1] : '');
  const [when, setWhen] = useState(
    edge.kind === 'feedback' ? String(edge.when) : edge.when === undefined ? '' : String(edge.when),
  );
  const [choice, setChoice] = useState('case' in edge && edge.case ? edge.case : '');
  const [map, setMap] = useState<Record<string, string>>(edge.kind === 'feedback' ? edge.map : {});
  const [limit, setLimit] = useState(
    edge.kind === 'feedback' && edge.limit !== undefined ? String(edge.limit) : '',
  );
  const [problem, setProblem] = useState('');
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    initialFocus: () => dialog.current?.querySelector<HTMLElement>('select'),
    onClose,
  });
  const sourceNode = graph.nodes.find((n) => n.id === source);
  const targetNode = graph.nodes.find((n) => n.id === target);
  const sourcePorts = sourceNode ? ports(sourceNode, types).outputs : {};
  const targetPorts = targetNode ? ports(targetNode, types).inputs : {};
  const nodes = graph.nodes;
  const caseNames = Array.isArray(sourceNode?.config.cases)
    ? (sourceNode!.config.cases as { name?: unknown }[])
        .map((item) => item?.name)
        .filter((name): name is string => typeof name === 'string')
    : [];
  const fallback = String(sourceNode?.config.fallback ?? 'none');

  function submit(event: FormEvent) {
    event.preventDefault();
    setProblem('');
    try {
      let next: Edge;
      if (kind === 'feedback') {
        if (!source || !target) throw Error('请选择连线的起点与终点。');
        if (!map || typeof map !== 'object' || Array.isArray(map)) throw Error('反馈映射必须是对象。');
        const parsed = limit.trim() === '' ? undefined : Number(limit);
        if (parsed !== undefined && (!Number.isSafeInteger(parsed) || parsed < 1))
          throw Error('迭代上限需要是正整数。');
        next = {
          kind: 'feedback',
          from: source,
          to: target,
          when: when === 'true',
          map: Object.fromEntries(Object.entries(map).map(([k, v]) => [k, String(v)])),
          ...(parsed !== undefined ? { limit: parsed } : {}),
        };
      } else if (kind === 'data') {
        if (!source || !sourcePort || !target || !targetPort)
          throw Error('请选择数据连线的起点端口和终点端口。');
        next = {
          kind: 'data',
          from: [source, sourcePort],
          to: [target, targetPort],
          ...(when ? { when: when === 'true' } : {}),
          ...(choice ? { case: choice } : {}),
        };
      } else {
        if (!source || !target) throw Error('请选择控制连线的起点与终点。');
        next = {
          kind: 'control',
          from: source,
          to: target,
          ...(when ? { when: when === 'true' } : {}),
          ...(choice ? { case: choice } : {}),
        };
      }
      onSave(next);
      close();
    } catch (error) {
      setProblem((error as Error).message);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="edge-edit-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="edge-edit-title">{mode === 'reconnect' ? '改接连线' : '编辑连线'}</h2>
          <p>保存时会整体校验类型、分支出口和来源；校验失败时保留原连线。</p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="edge-edit-kind">
              连线类型
            </label>
            <select
              id="edge-edit-kind"
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as Edge['kind']);
                setWhen('');
                setChoice('');
                setSourcePort('');
                setTargetPort('');
              }}
            >
              <option value="data">数据</option>
              <option value="control">控制</option>
              <option value="feedback">反馈</option>
            </select>
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="edge-edit-source">
              起点
            </label>
            <select
              id="edge-edit-source"
              value={source}
              onChange={(event) => {
                setSource(event.target.value);
                setSourcePort('');
                setWhen('');
                setChoice('');
              }}
            >
              <option value="">起点</option>
              {nodes
                .filter((n) => n.type !== 'end' && (kind !== 'feedback' || n.type === 'condition'))
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label ?? n.id}
                  </option>
                ))}
            </select>
          </div>
          {kind === 'data' && (
            <div className="proj-field">
              <label className="proj-label" htmlFor="edge-edit-source-port">
                起点输出端口
              </label>
              <select
                id="edge-edit-source-port"
                value={sourcePort}
                onChange={(event) => setSourcePort(event.target.value)}
              >
                <option value="">输出端口</option>
                {Object.entries(sourcePorts).map(([k, v]) => (
                  <option key={k} value={k}>
                    {k} · {v}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="edge-edit-target">
              终点
            </label>
            <select
              id="edge-edit-target"
              value={target}
              onChange={(event) => {
                setTarget(event.target.value);
                setTargetPort('');
              }}
            >
              <option value="">终点</option>
              {nodes
                .filter((n) => n.type !== 'start')
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label ?? n.id}
                  </option>
                ))}
            </select>
          </div>
          {kind === 'data' && (
            <div className="proj-field">
              <label className="proj-label" htmlFor="edge-edit-target-port">
                终点输入端口
              </label>
              <select
                id="edge-edit-target-port"
                value={targetPort}
                onChange={(event) => setTargetPort(event.target.value)}
              >
                <option value="">输入端口</option>
                {Object.entries(targetPorts).map(([k, v]) => (
                  <option key={k} value={k}>
                    {k} · {v}
                  </option>
                ))}
              </select>
            </div>
          )}
          {kind === 'feedback' ? (
            <>
              <div className="proj-field">
                <label className="proj-label" htmlFor="edge-edit-when">
                  终止条件
                </label>
                <select
                  id="edge-edit-when"
                  value={when}
                  onChange={(event) => setWhen(event.target.value)}
                >
                  <option value="true">条件为真时返回</option>
                  <option value="false">条件为假时返回</option>
                </select>
              </div>
              <JsonField label="下一轮输入名到条件输出名的映射" value={map} change={setMap} />
              <div className="proj-field">
                <label className="proj-label" htmlFor="edge-edit-limit">
                  本边迭代上限
                </label>
                <input
                  id="edge-edit-limit"
                  type="number"
                  min={1}
                  step={1}
                  value={limit}
                  placeholder="留空沿用运行上限"
                  onChange={(event) => setLimit(event.target.value)}
                />
              </div>
            </>
          ) : (
            <>
              {sourceNode?.type === 'condition' && (
                <div className="proj-field">
                  <label className="proj-label" htmlFor="edge-edit-branch">
                    条件分支
                  </label>
                  <select
                    id="edge-edit-branch"
                    value={when}
                    onChange={(event) => setWhen(event.target.value)}
                  >
                    <option value="">全部</option>
                    <option value="true">是</option>
                    <option value="false">否</option>
                  </select>
                </div>
              )}
              {sourceNode?.type === 'branch' && (
                <div className="proj-field">
                  <label className="proj-label" htmlFor="edge-edit-case">
                    分支出口
                  </label>
                  <select
                    id="edge-edit-case"
                    value={choice}
                    onChange={(event) => setChoice(event.target.value)}
                  >
                    <option value="">全部</option>
                    {[...caseNames, fallback].map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}
          {kind === 'feedback' && sourceNode?.type !== 'condition' && (
            <p className="proj-alert" role="alert">
              反馈连线只能从条件节点返回上游。
            </p>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" className="proj-btn danger" onClick={() => close(onDelete)}>
            断开连线
          </button>
          <button type="button" className="proj-btn" onClick={requestClose}>
            取消
          </button>
          <button type="submit" className="proj-btn primary">
            保存连线
          </button>
        </footer>
      </form>
    </dialog>
  );
}
