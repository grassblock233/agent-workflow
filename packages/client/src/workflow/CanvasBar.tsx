import type { PublicFrame } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import Icon from '../primitives/Icon';
import { frameTrail } from '../run/runLogic';
export default function CanvasBar({
  root,
  rootTitle,
  frameId,
  nodes,
  onFrame,
}: {
  root: PublicFrame;
  rootTitle: string;
  frameId: string;
  nodes?: NodeCatalog;
  onFrame: (frameId: string) => void;
}) {
  const trail = frameTrail(root, frameId, rootTitle, nodes) ?? [{ frameId, title: rootTitle }];
  if(frameId===root.id)return null;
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
    </div>
  );
}
