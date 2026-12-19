import type { PublicFrame } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { status } from '../api/index';
import { frameTrail, shortRunId } from '../run/runLogic';

export type CanvasFrameEntry = { id: string; frame: PublicFrame };

/**
 * Shared run/snapshot breadcrumb and frame selector. Draft editing keeps the Editor's own
 * breadcrumb; this bar is only shown while the canvas renders an execution frame.
 */
export default function CanvasBar({
  root,
  rootTitle,
  frames,
  frameId,
  nodes,
  onFrame,
  readonlyHint,
}: {
  root: PublicFrame;
  rootTitle: string;
  frames: readonly CanvasFrameEntry[];
  frameId: string;
  nodes?: NodeCatalog;
  onFrame: (frameId: string) => void;
  readonlyHint?: string;
}) {
  const trail = frameTrail(root, frameId, rootTitle, nodes) ?? [{ frameId, title: rootTitle }];
  const current = frames.find((item) => item.id === frameId);
  return (
    <div className="run-canvas-bar canvas-bar">
      <nav className="run-breadcrumb" aria-label="运行子图路径">
        {trail.map((step, index) => (
          <span key={step.frameId + ':' + index}>
            {index > 0 && (
              <span className="run-breadcrumb-sep" aria-hidden="true">
                ›
              </span>
            )}
            <button
              type="button"
              className={step.frameId === frameId ? 'is-current' : undefined}
              aria-current={step.frameId === frameId ? 'page' : undefined}
              onClick={() => {
                if (step.frameId !== frameId) onFrame(step.frameId);
              }}
            >
              {step.title}
            </button>
          </span>
        ))}
      </nav>
      <label className="run-frame-select">
        <span>帧</span>
        <select
          aria-label="选择子图帧"
          value={frameId}
          onChange={(event) => onFrame(event.target.value)}
        >
          {frames.map((item, index) => (
            <option key={item.id} value={item.id}>
              {item.id === root.id ? '根图' : '子图 ' + index} · {status(item.frame.status)} ·{' '}
              {shortRunId(item.id)}
            </option>
          ))}
        </select>
      </label>
      {current && (
        <small className="run-canvas-count">
          {status(current.frame.status)} · 节点 {current.frame.graph.nodes.length} · 边{' '}
          {current.frame.graph.edges.length}
        </small>
      )}
      {current?.frame.status === 'superseded' && (
        <small className="run-canvas-superseded">此帧已被替换，仅供查阅。</small>
      )}
      {readonlyHint && <small className="canvas-bar-hint">{readonlyHint}</small>}
    </div>
  );
}
