import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Values } from '@weave/contracts';
import { status } from '../api';
import { discussionGroups } from '../conversation/discussionRows';
import TeamView from '../run/TeamView';
import { runFrames, shortRunId } from '../run/runLogic';
import {
  arrange,
  portY,
  topology,
  flatten,
  overview,
  type OverviewItem,
  type OverviewSource,
  type OverviewLayout,
} from './overview';
import './overview.css';

type Focus = {
  current: Map<string, OverviewItem>;
  pick: (item: OverviewItem) => void;
  toggle: (item: OverviewItem) => void;
  selected?: string;
};
function Layer({ layout, focus }: { layout: OverviewLayout; focus: Focus }) {
  const { boxes, width, height, layer } = layout;
  const index = new Map(boxes.map((b) => [b.item.node.id, b]));
  let back = 0;
  return (
    <div className="overview-layer" style={{ width, height }}>
      <svg width={width} height={height}>
        {layer.graph.edges.map((e, i) => {
          const [from, out] = Array.isArray(e.from) ? e.from : [e.from, ''];
          const [to, input] = Array.isArray(e.to) ? e.to : [e.to, ''];
          const a = index.get(from),
            b = index.get(to);
          if (!a || !b) return null;
          const reverse = e.kind === 'feedback' || b.item.rank !== a.item.rank + 1;
          const origin = focus.current.get(JSON.stringify(a.item.path))!;
          const consumed = origin.used ?? 0;
          const start = out || (e.kind === 'feedback' ? Object.values(e.map ?? {})[0] : '');
          const end = input || (e.kind === 'feedback' ? Object.keys(e.map ?? {})[0] : '');
          const x = a.x + a.width,
            y = portY(layout, a, 'from', start),
            u = b.x,
            v = portY(layout, b, 'to', end);
          const folded = !reverse && u < x && b.y > a.y + a.height;
          const track = folded ? b.y - 36 : height - 20 - (reverse ? back++ * 32 : 0);
          const d =
            reverse || folded
              ? 'M ' + x + ' ' + y + ' h 12 V ' + track + ' H ' + (u - 12) + ' V ' + v + ' H ' + u
              : 'M ' +
                x +
                ' ' +
                y +
                ' C ' +
                (x + 47) +
                ' ' +
                y +
                ' ' +
                (u - 47) +
                ' ' +
                v +
                ' ' +
                u +
                ' ' +
                v;
          const branch =
            start || (e as { branch?: string }).branch || (e.when === undefined ? '' : e.when ? 'yes' : 'no');
          const label =
            (branch === 'no' ? '否' : branch === 'yes' ? '是' : branch || '控制') +
            (end ? ' → ' + end : '') +
            (e.kind === 'feedback' ? ' · 回边 ' + consumed + '/' + (e.limit ?? 3) : '');
          return (
            <g key={i}>
              <title>
                {a.item.path.join('/')} · {start} → {b.item.path.join('/')} · {end} · {label}
              </title>
              <path
                d={d}
                fill="none"
                stroke="currentColor"
                markerEnd="url(#overview-tip)"
                strokeDasharray={e.kind === 'memory' ? '4 4' : undefined}
              />
              <circle cx={x} cy={y} r={3} />
              <circle cx={u} cy={v} r={3} />
              <text x={(x + u) / 2} y={reverse || folded ? track - 6 : (y + v) / 2 - 7} textAnchor="middle">
                {e.kind !== 'feedback' && label.length > 15 ? label.slice(0, 14) + '…' : label}
              </text>
            </g>
          );
        })}
      </svg>
      {boxes.map(({ item: cached, x, y, width, height, child }) => {
        const item = focus.current.get(JSON.stringify(cached.path))!;
        return (
          <div
            key={item.key}
            data-overview={item.key}
            data-expanded={!!child}
            data-stage={item.unpublished ? undefined : item.slot?.status}
            className={
              'overview-box' +
              (item.key === focus.selected ? ' selected' : '') +
              (item.active ? ' active' : '')
            }
            style={{ left: x, top: y, width, height }}
          >
            <header>
              <button type="button" title={item.path.join('/')} onClick={() => focus.pick(item)}>
                {item.node.label || item.node.id}
              </button>
              {item.child && (
                <button type="button" onClick={() => focus.toggle(item)}>
                  {child ? '收起' : '展开'}
                </button>
              )}
            </header>
            <small>
              {item.unpublished
                ? '本轮尚未发布 · '
                : item.slot && status(item.slot.status) + ' · 第 ' + item.slot.round + ' 轮 '}
              {item.issue ??
                (item.child ? item.active + ' 活动 · ' + item.pending + ' 待处理' : item.node.id)}
            </small>
            {item.board && (
              <small>
                {item.board.plans.length
                  ? '计划 v' +
                    item.board.plans.at(-1)?.version +
                    (item.board.plans.at(-1)?.decision ? '' : ' · 待确认')
                  : '尚未生成团队'}
              </small>
            )}
            {child && (
              <div style={{ position: 'absolute', left: 11, top: 63 }}>
                <Layer layout={child} focus={focus} />
                <svg className="overview-ports" width={child.width} height={child.height}>
                  {(['from', 'to'] as const).flatMap((side) => {
                    const inner = child.boxes.find(
                      (i) => i.item.node.type === (side === 'from' ? 'end' : 'start'),
                    );
                    if (!inner) return [];
                    const ports = new Set(
                      layer.graph.edges.flatMap((e) => {
                        const endpoint = e[side];
                        if (e.kind === 'feedback' && e[side] === item.node.id)
                          return side === 'from' ? Object.values(e.map) : Object.keys(e.map);
                        return Array.isArray(endpoint) && endpoint[0] === item.node.id ? [endpoint[1]] : [];
                      }),
                    );
                    return [...ports].map((port) => {
                      const py = portY(child, inner, side === 'from' ? 'to' : 'from', port);
                      const left = side === 'to';
                      return (
                        <g key={side + port}>
                          <title>
                            {item.path.join('/')} · {port}
                          </title>
                          <line
                            x1={left ? -12 : inner.x + inner.width}
                            x2={left ? inner.x : child.width + 12}
                            y1={py}
                            y2={py}
                            stroke="currentColor"
                            markerEnd="url(#overview-tip)"
                          />
                          <circle cx={left ? -12 : child.width + 12} cy={py} r={4} />
                        </g>
                      );
                    });
                  })}
                </svg>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default function Overview({
  source,
  close,
  origin,
}: {
  source: OverviewSource;
  close: () => void;
  origin: string;
}) {
  const modal = useRef<HTMLDialogElement>(null),
    area = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [selection, selectPath] = useState<string>();
  const [scale, zoom] = useState(1);
  const [rounds, setRounds] = useState<Record<string, number>>({});
  const { run } = source;
  const root = useMemo(() => overview({ ...source, rounds }), [source, rounds]);
  const all = flatten(root);
  const open = new Set(all.filter((i) => expanded.has(JSON.stringify(i.path))).map((i) => i.key));
  const setOpen = (next: Set<string> | ((keys: Set<string>) => Set<string>)) => {
    const keys = typeof next === 'function' ? next(open) : next;
    setExpanded(new Set(all.filter((i) => keys.has(i.key)).map((i) => JSON.stringify(i.path))));
  };
  const visible = flatten(root, open);
  const shape = topology(root, open);
  const layout = useMemo(() => arrange(root, open), [shape]);
  const current = new Map(all.map((i) => [JSON.stringify(i.path), i]));
  const displayPath = (i: OverviewItem) =>
    i.path.slice(1).map((id, n) => current.get(JSON.stringify(i.path.slice(0, n + 2)))?.node.label || id);
  const item = all.find((i) => JSON.stringify(i.path) === selection);
  const selected = item?.key;
  const select = (item: OverviewItem) => selectPath(JSON.stringify(item.path));
  const active = all.filter((i) => !i.child && i.active);
  const drag = useRef<{ x: number; y: number } | undefined>(undefined);
  function fit() {
    const el = area.current!;
    zoom(Math.min(1, (el.clientWidth - 24) / layout.width, (el.clientHeight - 24) / layout.height));
    el.scrollTo(0, 0);
  }
  useLayoutEffect(() => {
    const el = modal.current!;
    el.showModal();
    fit();
    return () => el.close();
  }, []);
  function locate(i: OverviewItem) {
    select(i);
    setOpen(
      (old) =>
        new Set([
          ...old,
          ...all
            .filter(
              (p) => p.child && p.path.length < i.path.length && p.path.every((v, n) => v === i.path[n]),
            )
            .map((p) => p.key),
        ]),
    );
    requestAnimationFrame(() =>
      Array.from(area.current?.querySelectorAll<HTMLElement>('[data-overview]') ?? [])
        .find((el) => el.dataset.overview === i.key)
        ?.scrollIntoView({
          block: 'center',
          inline: i.child ? 'start' : 'center',
        }),
    );
  }
  function step(delta: number) {
    const pos = active.findIndex((i) => i.key === selected);
    if (active.length) locate(active[pos < 0 ? 0 : (pos + delta + active.length) % active.length]);
  }
  const visibleFrames = new Set(all.map((i) => i.slot?.child?.id));
  const frames = run ? runFrames(run.graph).filter((f) => f === run.graph || visibleFrames.has(f.id)) : [];
  const groups = discussionGroups(run?.discussion.filter((d) => d.nodeInvocationId === item?.slot?.id) ?? []);
  return (
    <dialog
      className="workflow-overview"
      ref={modal}
      onCancel={close}
      aria-label="工作流全览"
      onKeyDown={(e) => e.stopPropagation()}
    >
      <header>
        <strong>工作流全览 · 只读</strong>
        <span>
          {origin} {run && shortRunId(run.id)}
        </span>
        <button onClick={() => setOpen(new Set())}>全部收起</button>
        <button
          onClick={() => setOpen(new Set([...open, ...visible.filter((i) => i.child).map((i) => i.key)]))}
        >
          展开一层
        </button>
        <button onClick={() => setOpen(new Set(all.filter((i) => i.child).map((i) => i.key)))}>
          全部展开
        </button>
        <button onClick={fit}>适应画布</button>
        <button
          disabled={!item}
          onClick={() => {
            if (!item) return;
            zoom(1);
            locate(item);
          }}
        >
          聚焦选中
        </button>
        <button aria-label="缩小" onClick={() => zoom(Math.max(0.05, scale / 1.2))}>
          −
        </button>
        {Math.round(scale * 100)}%
        <button aria-label="放大" onClick={() => zoom(Math.min(4, scale * 1.2))}>
          ＋
        </button>
        {run && (
          <>
            <button disabled={!active.length} onClick={() => step(-1)}>
              上一个
            </button>
            <button disabled={!active.length} onClick={() => step(1)}>
              定位当前执行
            </button>
            <button disabled={!active.length} onClick={() => step(1)}>
              下一个
            </button>
          </>
        )}
        <button onClick={close}>返回</button>
      </header>
      <div className="overview-main">
        <div
          className="overview-scroll"
          ref={area}
          onPointerDown={(e) => {
            if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = {
              x: e.clientX + e.currentTarget.scrollLeft,
              y: e.clientY + e.currentTarget.scrollTop,
            };
          }}
          onPointerMove={(e) => {
            if (drag.current)
              e.currentTarget.scrollTo(drag.current.x - e.clientX, drag.current.y - e.clientY);
          }}
          onLostPointerCapture={() => (drag.current = undefined)}
        >
          <svg width="0" height="0" style={{ position: 'absolute' }}>
            <defs>
              <marker id="overview-tip" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0 0L8 4L0 8Z" />
              </marker>
            </defs>
          </svg>
          <div
            style={{
              width: layout.width * scale,
              height: layout.height * scale,
              overflow: 'hidden',
              margin: 'auto',
              flex: 'none',
            }}
          >
            <div
              style={{
                transform: 'scale(' + scale + ')',
                transformOrigin: 'top left',
              }}
            >
              <Layer
                layout={layout}
                focus={{
                  current,
                  selected,
                  pick: select,
                  toggle: (i) => {
                    const next = new Set(open);
                    if (!next.delete(i.key)) next.add(i.key);
                    setOpen(next);
                  },
                }}
              />
            </div>
          </div>
        </div>
        <aside>
          <strong className="overview-title">{source.workflow.name}</strong>
          {!item && <p className="overview-hint">选择节点查看详情，也可按路径定位。拖动空白处平移。</p>}
          {frames
            .filter((f) => f.history.length)
            .map((f) => (
              <label key={f.id}>
                {all.find((i) => i.slot?.child?.id === f.id)?.node.label ||
                  f.graph.nodes.find((n) => n.type === 'start')?.label ||
                  source.workflow.name}{' '}
                · 帧 {shortRunId(f.id)}
                <select
                  value={rounds[f.id] ?? ''}
                  onChange={(e) => {
                    const next = { ...rounds };
                    if (e.target.value) next[f.id] = Number(e.target.value);
                    else delete next[f.id];
                    setRounds(next);
                  }}
                >
                  <option value="">当前轮</option>
                  {[...new Set([...f.history, ...f.slots].map((s) => s.round))].map((r) => (
                    <option value={r} key={r}>
                      第 {r} 轮
                    </option>
                  ))}
                </select>
              </label>
            ))}
          <select
            aria-label="定位节点路径"
            value={item?.key ?? ''}
            onChange={(e) => {
              const target = all.find((i) => i.key === e.target.value);
              if (target) locate(target);
            }}
          >
            <option value="">选择节点</option>
            {all.map((i) => (
              <option key={i.key} value={i.key}>
                {displayPath(i).join(' / ')} · {i.node.id}
              </option>
            ))}
          </select>
          {[
            ...root.issues,
            ...all.flatMap((i) => [
              ...(i.child?.issues ?? []),
              ...(i.issue ? [i.path.join('/') + ' · ' + i.issue] : []),
            ]),
          ].map((s, n) => (
            <p key={n}>{s}</p>
          ))}
          {item && (
            <>
              <nav>
                {item.path.slice(1).map((id, n) => (
                  <button
                    key={n}
                    onClick={() =>
                      locate(
                        all.find(
                          (i) => i.path.length === n + 2 && i.path.every((s, j) => s === item.path[j]),
                        )!,
                      )
                    }
                  >
                    › {displayPath(item)[n]}
                  </button>
                ))}
              </nav>
              <h3>{item.node.label || item.node.id}</h3>
              {item.board ? (
                <TeamView key={item.key} board={item.board} />
              ) : (
                item.node.config.mode === 'supervisor' && <p>尚未生成团队</p>
              )}
              {item.unpublished && <p>本轮尚未发布结果</p>}
              {!item.unpublished && item.slot && (
                <>
                  <p>
                    {status(item.slot.status)} · 第 {item.slot.round} 轮 {item.slot.reason}
                  </p>
                  {groups.map((g, n) => (
                    <section key={n}>
                      <strong>{g.title}</strong>
                      {g.rows.map((r) => {
                        const d = r.detail as Values;
                        return (
                          <p key={r.id}>
                            {String(d.role ?? d.speaker ?? '')} {String(d.text ?? d.conclusion ?? '')}
                          </p>
                        );
                      })}
                    </section>
                  ))}
                  {Object.entries(item.slot.output ?? {}).map(([k, v]) => (
                    <p key={k}>
                      {k} · {typeof v === 'string' ? v : JSON.stringify(v)}
                    </p>
                  ))}
                </>
              )}
              {!run && (item.node.type === 'input' || item.node.type === 'constant') && <p>{String(item.node.config.value ?? '')}</p>}
            </>
          )}
        </aside>
      </div>
    </dialog>
  );
}
