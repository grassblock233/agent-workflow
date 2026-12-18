import { useState } from 'react';
import type { Edge, Graph } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { JsonField } from '../primitives/JsonField';
import { ports } from './graph';

export function LinkForm({
  graph,
  types,
  add,
}: {
  graph: Graph;
  types: NodeCatalog;
  add: (edge: Edge) => void;
}) {
  const [a, setA] = useState(''),
    [b, setB] = useState(''),
    [kind, setKind] = useState('data'),
    [when, setWhen] = useState(''),
    [choice, setChoice] = useState(''),
    [limit, setLimit] = useState('');
  function options(output: boolean) {
    return graph.nodes
      .filter((n) => n.type !== (output ? 'end' : 'start'))
      .flatMap((n) => {
        const p = ports(n, types);
        return kind === 'data'
          ? Object.entries((output ? p.outputs : p.inputs) ?? {}).map(([k, v]) => (
              <option key={n.id + '/' + k} value={n.id + '/' + k}>
                {n.label ?? n.id} · {k} ({v})
              </option>
            ))
          : [
              <option key={n.id} value={n.id}>
                {n.label ?? n.id}
              </option>,
            ];
      });
  }
  const src = graph.nodes.find((n) => n.id === a.split('/')[0]),
    dst = graph.nodes.find((n) => n.id === b.split('/')[0]);
  const [map, setMap] = useState<Record<string, string>>({});
  const branch = when === '' ? {} : { when: when === 'true' };
  return (
    <div className="stack">
      <select
        aria-label="连线类型"
        value={kind}
        onChange={(e) => {
          setKind(e.target.value);
          setA('');
          setB('');
          setWhen('');
          setChoice('');
          setLimit('');
        }}
      >
        <option value="data">数据</option>
        <option value="control">控制</option>
        <option value="feedback">反馈</option>
      </select>
      <select
        aria-label="连线起点"
        value={a}
        onChange={(e) => {
          setA(e.target.value);
          setWhen('');
          setChoice('');
          setLimit('');
        }}
      >
        <option value="">起点</option>
        {options(true)}
      </select>
      <select aria-label="连线终点" value={b} onChange={(e) => setB(e.target.value)}>
        <option value="">终点</option>
        {options(false)}
      </select>
      {src?.type === 'condition' && (
        <label>
          分支
          <select value={when} onChange={(e) => setWhen(e.target.value)}>
            <option value="">全部</option>
            <option value="true">是</option>
            <option value="false">否</option>
          </select>
        </label>
      )}
      {src?.type === 'branch' && kind !== 'feedback' && (
        <label>
          分支出口
          <select value={choice} onChange={(e) => setChoice(e.target.value)}>
            <option value="">全部</option>
            {[
              ...(Array.isArray(src.config.cases)
                ? (src.config.cases as { name?: unknown }[])
                    .map((c) => c?.name)
                    .filter((n): n is string => typeof n === 'string')
                : []),
              String(src.config.fallback ?? 'none'),
            ].map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind === 'feedback' && (
        <>
          <JsonField label="下一轮输入名到条件输出名的映射" value={map} change={setMap} />
          <label>
            本边迭代上限
            <input
              type="number"
              min={1}
              step={1}
              value={limit}
              placeholder="留空沿用运行上限"
              onChange={(e) => setLimit(e.target.value)}
            />
          </label>
        </>
      )}
      <button
        disabled={!src || !dst || (kind === 'feedback' && when === '')}
        onClick={() =>
          add(
            kind === 'data'
              ? {
                  kind,
                  from: a.split('/') as [string, string],
                  to: b.split('/') as [string, string],
                  ...branch,
                  ...(choice ? { case: choice } : {}),
                }
              : kind === 'control'
                ? { kind, from: a, to: b, ...branch, ...(choice ? { case: choice } : {}) }
                : {
                    kind: 'feedback',
                    from: a,
                    to: b,
                    when: when === 'true',
                    map,
                    ...(limit.trim() ? { limit: Number(limit) } : {}),
                  },
        )
        }
      >
        连接
      </button>
    </div>
  );
}
