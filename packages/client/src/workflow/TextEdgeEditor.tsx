import Select from '../primitives/Select';
import { loopBody } from '@weave/workflow/graph';
import { useRef, useState } from 'react';
import type { Graph, Edge } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { useModalDialog } from '../projects/useModalDialog';
import { binaryNode, from, to, nodeTitle, ports, textBranch, checkReplacement } from './graph';

export function TextEdgeEditor({
  graph,
  types,
  edge,
  onClose,
  save,
}: {
  graph: Graph;
  types: NodeCatalog;
  edge: Edge;
  onClose: () => void;
  save: (edge: Edge) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { requestClose, onCancel, close } = useModalDialog({ dialog, onClose });
  const [kind, kindSet] = useState(edge.kind);
  const [a, setA] = useState(from(edge)),
    [b, setB] = useState(to(edge));
  const [output, setOutput] = useState(textBranch(edge) ?? (edge.kind === 'data' ? edge.from[1] : ''));
  const [input, setInput] = useState(Array.isArray(edge.to) ? edge.to[1] : '');
  const [limit, setLimit] = useState(String(edge.kind === 'feedback' ? (edge.limit ?? 3) : 3));
  type Policy = Extract<Edge, {kind:'feedback'}>['reviewConfirmation'];
  const [policy, setPolicy] = useState<Policy>(edge.kind === 'feedback' ? edge.reviewConfirmation : undefined);
  const [error, setError] = useState('');
  const src = graph.nodes.find((n) => n.id === a),
    dst = graph.nodes.find((n) => n.id === b);
  const body =
    kind === 'feedback' && a && b
      ? loopBody(graph, {
          kind: 'feedback',
          from: a,
          to: b,
          when: output === 'yes',
          map: { [input]: output },
        })
      : new Set<string>();
  const binary = src && binaryNode(src);
  function options(direction: 'inputs' | 'outputs') {
    const n = direction === 'inputs' ? dst : src;
    if (!n) return null;
    const labels = n.config[direction];
    return Object.keys(ports(n, types)[direction]).map((id) => (
      <option key={id} value={id}>
        {direction === 'outputs' && binary
          ? id === 'yes'
            ? '是'
            : '否'
          : (Array.isArray(labels) && labels.find((p) => p.id === id)?.label) || id}
      </option>
    ));
  }
  return (
    <dialog
      ref={dialog}
      onCancel={onCancel}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="text-link-title"
    >
      <form
        className="proj-dialog-layout"
        onSubmit={(event) => {
          event.preventDefault();
          try {
            const value =
              kind === 'control'
                ? {
                    kind,
                    from: a,
                    to: b,
                    ...(binary ? { branch: output } : {}),
                  }
                : {
                    kind,
                    from: [a, output],
                    to: [b, input],
                    ...(kind === 'feedback' ? { limit: Number(limit), ...(policy && {reviewConfirmation: policy}) } : {}),
                  };
            const candidate = {
              ...value,
              id: crypto.randomUUID(),
            } as Graph['edges'][number];
            checkReplacement(graph, -1, candidate, types);
            save(candidate);
            close();
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      >
        <header className="proj-dialog-head">
          <h2 id="text-link-title">添加连线</h2>
        </header>
        <div className="proj-dialog-body stack">
          {error && <p role="alert">{error}</p>}
          <label>
            连线类型
            <Select value={kind} onChange={(e) => kindSet(e.target.value as Edge['kind'])}>
              <option value="data">数据</option>
              <option value="control">控制</option>
              <option value="feedback">回边</option>
            </Select>
          </label>
          <label>
            起点
            <Select
              required
              value={a}
              onChange={(e) => {
                setA(e.target.value);
                setOutput('');
              }}
            >
              <option value="">选择节点</option>
              {graph.nodes
                .filter((n) => n.type !== 'end' && (kind !== 'feedback' || binaryNode(n)))
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {nodeTitle(n, types)} · {n.id}
                  </option>
                ))}
            </Select>
          </label>
          {(binary || kind !== 'control') && (
            <label>
              {binary ? '分支' : '输出端口'}
              <Select required value={output} onChange={(e) => setOutput(e.target.value)}>
                <option value="">选择出口</option>
                {options('outputs')}
              </Select>
            </label>
          )}
          <label>
            终点
            <Select
              required
              value={b}
              onChange={(e) => {
                setB(e.target.value);
                setInput('');
              }}
            >
              <option value="">选择节点</option>
              {graph.nodes
                .filter((n) => n.type !== 'start' && a !== n.id)
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {nodeTitle(n, types)} · {n.id}
                  </option>
                ))}
            </Select>
          </label>
          {kind !== 'control' && (
            <label>
              输入端口
              <Select required value={input} onChange={(e) => setInput(e.target.value)}>
                <option value="">选择入口</option>
                {options('inputs')}
              </Select>
            </label>
          )}
          {kind === 'feedback' && (
            <>
              <label>
                自动退回次数
                <input
                  required
                  type="number"
                  min={0}
                  step={1}
                  value={limit}
                  onChange={(e) => setLimit(e.target.value)}
                />
              </label>
              {src?.config.mode === 'judge' && dst?.config.mode === 'supervisor' && output === 'no' && <>
                <label><input type="checkbox" checked={!!policy}
                  onChange={e => setPolicy(e.target.checked ? {initial:'none',additions:true,acceptRisk:false} : undefined)}/>
                  每次独立审查退回前确认</label>
                {policy && <>
                  <label>初始选择<Select value={policy.initial ?? 'none'}
                    onChange={e => setPolicy({...policy,initial:e.target.value as NonNullable<Policy>['initial']})}>
                    <option value="none">不勾选</option><option value="critical">仅严重项</option><option value="all">全选</option>
                  </Select></label>
                  <label><input type="checkbox" checked={policy.additions !== false}
                    onChange={e => setPolicy({...policy, additions:e.target.checked})}/>允许补充任务</label>
                  <label><input type="checkbox" checked={!!policy.acceptRisk}
                    onChange={e => setPolicy({...policy, acceptRisk:e.target.checked})}/>允许接受风险和未受审结束</label>
                </>}
              </>}
              {body.size > 0 && (
                <section className="loop-preview">
                  <strong>每次退回将重跑 {body.size} 个节点</strong>
                  <p>{[...body].map((id) => graph.nodes.find((n) => n.id === id)?.label || id).join('、')}</p>
                  <small>范围内的写入和其他外部操作可能重复执行。请将只需执行一次的操作放到退出分支。</small>
                </section>
              )}
              <small>
                请先连接另一分支作为出口。回边只能接到上游的可选或有默认值的空闲输入。设为 0
                时每次退回前都请求许可。
              </small>
            </>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" onClick={requestClose}>
            取消
          </button>
          <button type="submit">保存连线</button>
        </footer>
      </form>
    </dialog>
  );
}
