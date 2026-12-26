import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  HourglassIcon,
  LockIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  WorkflowIcon,
  XIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { CountBadge } from '@/components/patterns/count-badge';
import { startSortDrag } from '../sortDrag';

/** Snapshot previews are read-only, so they live outside the workflow tab values. */
export const SNAPSHOT_TAB_VALUE = '__snapshot__';

export type WorkflowTabModel = {
  id: string;
  name: string;
  active: boolean;
  title: string;
  dirty: boolean;
  pending: number;
  badgeText: string;
  activeRun: boolean;
  failedRun: boolean;
  runStatus?: string;
};

export type WorkflowTabsProps = {
  snapshot: boolean;
  snapshotName: string;
  tabs: WorkflowTabModel[];
  onMove: (id: string, to: number) => void;
  onClose: (id: string, trigger: HTMLElement | null) => void;
};

const triggerClass =
  'studio-tab-main flex-none cursor-pointer touch-pan-y justify-start gap-1.5 rounded-2xl border-0 px-2 py-0 text-xs font-normal text-muted-foreground after:hidden hover:bg-accent hover:text-foreground data-active:bg-transparent data-active:font-semibold data-active:text-primary max-w-[180px] max-[720px]:max-w-[150px] [.is-sorting_&]:cursor-grabbing';

function RunStatusIcon({ status }: { status?: string }) {
  return status === 'waiting' || status === 'paused' || status === 'pausing' || status === 'cancelling' ? (
    <HourglassIcon aria-hidden="true" />
  ) : (
    <RefreshCwIcon aria-hidden="true" />
  );
}

export default function WorkflowTabs({
  snapshot,
  snapshotName,
  tabs,
  onMove,
  onClose,
}: WorkflowTabsProps) {
  return (
    <TabsList
      variant="line"
      aria-label={snapshot ? '运行历史' : '打开的工作流'}
      className="studio-tabs h-9 min-w-0 flex-1 items-center justify-start gap-1 overflow-x-auto overflow-y-hidden bg-transparent p-0.5 group-data-horizontal/tabs:h-9 [scrollbar-width:none]"
    >
      {snapshot ? (
        <div className="studio-tab is-active flex h-8 min-w-0 flex-none items-center rounded-2xl border border-border bg-card text-primary shadow-sm">
          <TabsTrigger
            value={SNAPSHOT_TAB_VALUE}
            id="studio-snapshot-tab"
            title={snapshotName}
            className={cn(triggerClass, 'cursor-default')}
          >
            <LockIcon aria-hidden="true" />
            <span className="studio-tab-name min-w-0 truncate">{snapshotName}</span>
          </TabsTrigger>
        </div>
      ) : (
        tabs.map((tab) => (
          <div
            key={tab.id}
            className={cn(
              'studio-tab flex h-8 min-w-0 flex-none items-center rounded-2xl border transition-[transform,background-color,border-color,color] duration-150 motion-reduce:transition-none',
              tab.active
                ? 'is-active border-border bg-card text-primary shadow-sm'
                : 'border-transparent text-muted-foreground hover:bg-accent',
              '[.is-sorting_&.is-dragging]:z-[1] [.is-sorting_&.is-dragging]:rounded-2xl [.is-sorting_&.is-dragging]:border-primary [.is-sorting_&.is-dragging]:bg-card [.is-sorting_&.is-dragging]:shadow-md [.is-sorting_&.is-dragging]:cursor-grabbing',
            )}
          >
            <TabsTrigger
              value={tab.id}
              id={'studio-tab-' + tab.id}
              className={triggerClass}
              title={tab.title}
              onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) =>
                startSortDrag(event, (to) => onMove(tab.id, to))
              }
            >
              <WorkflowIcon aria-hidden="true" />
              <span className="studio-tab-name min-w-0 truncate">{tab.name}</span>
              {tab.pending > 0 && (
                <CountBadge tone="primary" className="studio-tab-pending" aria-label={tab.badgeText}>
                  {tab.pending}
                </CountBadge>
              )}
              {tab.activeRun && (
                <span
                  className={cn(
                    'studio-tab-status inline-flex flex-none items-center',
                    'is-' + (tab.runStatus ?? 'running'),
                    tab.runStatus === 'waiting' ||
                      tab.runStatus === 'paused' ||
                      tab.runStatus === 'pausing' ||
                      tab.runStatus === 'cancelling'
                      ? 'text-warning'
                      : 'text-primary',
                  )}
                  title={tab.badgeText}
                  aria-label={tab.badgeText}
                >
                  <RunStatusIcon status={tab.runStatus} />
                </span>
              )}
              {tab.failedRun && !tab.activeRun && (
                <span
                  className="studio-tab-status is-failed inline-flex flex-none items-center text-destructive"
                  title={tab.badgeText}
                  aria-label={tab.badgeText}
                >
                  <TriangleAlertIcon aria-hidden="true" />
                </span>
              )}
              {tab.dirty && (
                <span
                  className="studio-dirty-dot size-1.5 flex-none rounded-full bg-warning"
                  aria-hidden="true"
                />
              )}
            </TabsTrigger>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="studio-tab-close mr-0.5 size-[23px] flex-none text-muted-foreground hover:bg-accent hover:text-foreground"
                    aria-label={`关闭标签：${tab.name}`}
                    onClick={(event) => onClose(tab.id, event.currentTarget)}
                  />
                }
              >
                <XIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>关闭标签（不会终止运行，工作流文件保留）</TooltipContent>
            </Tooltip>
          </div>
        ))
      )}
      {!snapshot && !tabs.length && (
        <span className="studio-tabs-empty px-1.5 py-1 text-xs text-muted-foreground">
          没有打开的工作流标签
        </span>
      )}
    </TabsList>
  );
}
