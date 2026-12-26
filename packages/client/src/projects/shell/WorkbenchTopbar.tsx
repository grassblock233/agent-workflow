import type { RefObject } from 'react';
import type { ProjectInfo } from '@weave/contracts';
import { ListIcon, TriangleAlertIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

type Props = {
  narrow: boolean;
  drawer: boolean;
  desktop: boolean;
  project?: ProjectInfo;
  navButtonRef: RefObject<HTMLButtonElement | null>;
  onOpenDrawer: () => void;
  onMissing: () => void;
};

export default function WorkbenchTopbar({
  narrow,
  drawer,
  desktop,
  project,
  navButtonRef,
  onOpenDrawer,
  onMissing,
}: Props) {
  return (
    <header className="studio-topbar flex flex-none flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-background px-[clamp(14px,2.2vw,22px)] py-1.5">
      {narrow && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                ref={navButtonRef}
                type="button"
                variant="ghost"
                size="icon"
                className="studio-icon-btn grid size-8 flex-none place-items-center rounded-xl bg-transparent p-0 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                aria-label="打开导航"
                aria-expanded={drawer}
                aria-controls="studio-sidebar"
                onClick={onOpenDrawer}
              />
            }
          >
            <ListIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>打开导航</TooltipContent>
        </Tooltip>
      )}
      <div className="studio-titles flex min-w-0 flex-1 items-center gap-3">
        {desktop ? (
          !project && (
            <span className="studio-desktop-loading text-sm text-muted-foreground">正在读取工程…</span>
          )
        ) : (
          <h1
            className="max-w-[65%] flex-none truncate text-[15px] leading-snug font-semibold tracking-[0.003em]"
            title={project?.name}
          >
            {project?.name ?? '正在读取工程…'}
          </h1>
        )}
        {project && (
          <code
            className="studio-path block max-w-full truncate font-mono text-[11px] leading-[1.45] text-muted-foreground"
            title={project.path}
          >
            {project.path}
          </code>
        )}
      </div>
      {project && project.missing.length > 0 && (
        <div className="studio-top-actions ml-auto flex flex-wrap items-center justify-end gap-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="studio-missing gap-1.5 border-warning/35 bg-warning/10 text-warning hover:bg-warning/15 hover:text-warning"
                  onClick={onMissing}
                />
              }
            >
              <TriangleAlertIcon data-icon="inline-start" aria-hidden="true" />
              缺失 {project.missing.length} 项依赖
            </TooltipTrigger>
            <TooltipContent>查看缺失依赖</TooltipContent>
          </Tooltip>
        </div>
      )}
    </header>
  );
}
