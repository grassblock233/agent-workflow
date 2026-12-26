import type { PublicFrame } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { CanvasBreadcrumb } from '@/components/patterns/canvas-breadcrumb';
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
    <CanvasBreadcrumb
      label="运行子图路径"
      crumbs={trail.map((step, index) => ({
        key: step.frameId + ':' + index,
        label: step.title,
        title: step.title,
        current: step.frameId === frameId,
        onSelect: () => onFrame(step.frameId),
      }))}
    />
  );
}
