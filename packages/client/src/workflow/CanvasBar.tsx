import type { PublicFrame } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { frameTrail } from '../run/runLogic';

const CRUMB =
  'pointer-events-auto inline-flex min-h-7 min-w-0 max-w-[18em] items-center rounded-lg border border-border bg-card px-2.5 text-sm shadow-sm';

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
      <Breadcrumb className="run-breadcrumb" aria-label="运行子图路径">
        <BreadcrumbList className="gap-1 text-xs">
          {trail.map((step, index) => (
            <BreadcrumbItem key={step.frameId + ':' + index}>
              {step.frameId === frameId ? (
                <BreadcrumbPage title={step.title} className={`${CRUMB} font-normal text-foreground`}>
                  <span className="min-w-0 truncate">{step.title}</span>
                </BreadcrumbPage>
              ) : (
                <>
                  <BreadcrumbLink
                    render={
                      <button
                        type="button"
                        title={step.title}
                        className={`${CRUMB} text-foreground hover:bg-muted`}
                        onClick={() => onFrame(step.frameId)}
                      />
                    }
                  >
                    <span className="min-w-0 truncate">{step.title}</span>
                  </BreadcrumbLink>
                  <BreadcrumbSeparator />
                </>
              )}
            </BreadcrumbItem>
          ))}
        </BreadcrumbList>
      </Breadcrumb>
    </div>
  );
}
