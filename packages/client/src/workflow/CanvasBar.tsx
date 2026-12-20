import type { PublicFrame } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { status } from '../api/index';
import Icon from '../primitives/Icon';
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
            {index > 0 && <Icon name="chevron-right" size={11} />}
            {step.frameId === frameId ? (
              <span aria-current="page" title={step.title}>{step.title}</span>
            ) : (
              <button type="button" title={step.title} onClick={() => onFrame(step.frameId)}>
                {step.title}
              </button>
            )}
          </span>
        ))}
      </nav>
      <label className="run-frame-select">
        <span>执行帧</span>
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
        <Icon name="chevron-down" size={12} />
      </label>
      {current?.frame.status === 'superseded' && (
        <small className="run-canvas-superseded">此帧已被替换，仅供查阅。</small>
      )}
      {readonlyHint && <small className="canvas-bar-hint">{readonlyHint}</small>}
    </div>
  );
}
