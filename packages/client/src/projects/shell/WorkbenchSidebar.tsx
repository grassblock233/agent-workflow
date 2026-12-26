import { useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import type { ProjectInfo, Resource, Workflow } from '@weave/contracts';
import {
  BotIcon,
  BoxesIcon,
  ChevronDownIcon,
  GripVerticalIcon,
  HistoryIcon,
  HourglassIcon,
  LayoutTemplateIcon,
  PanelLeftIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  TriangleAlertIcon,
  WorkflowIcon,
  WrenchIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { CountBadge } from '@/components/patterns/count-badge';
import PanelSeparator from '../../layout/PanelSeparator';
import { usePanelResize } from '../../layout/usePanelResize';
import type { EditorState } from '../../workflow/Editor';
import type { ProjectPageView, ProjectView } from '../logic';
import ProjectMenu from '../ProjectMenu';
import { workflowRunBadge, workflowRunBadgeText } from '../runBinding';
import { startSortDrag } from '../sortDrag';

const navItems = [
  { view: 'templates', label: '工作流模板库', icon: LayoutTemplateIcon },
  { view: 'agents', label: 'Agent 节点库', icon: BotIcon },
  { view: 'tools', label: '能力库', icon: WrenchIcon },
  { view: 'modules', label: '模块库', icon: BoxesIcon },
  { view: 'runs', label: '运行历史', icon: HistoryIcon },
] as const;

const navItemClass =
  'studio-nav-item data-active:bg-primary/10 data-active:font-medium data-active:text-primary';

const workflowLinkClass =
  'studio-workflow-link h-7 min-w-0 flex-1 justify-start gap-2 rounded-xl px-2.5 py-0 text-left text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-muted-foreground aria-[current=page]:bg-transparent aria-[current=page]:font-medium aria-[current=page]:text-primary';

type Props = {
  project?: ProjectInfo;
  workflows: Resource<Workflow>[];
  activeId?: string;
  view: ProjectView;
  bindings: Record<string, string>;
  editorStates: Record<string, EditorState>;
  locked: boolean;
  sidebarRef: RefObject<HTMLElement | null>;
  sidebarToggleRef: RefObject<HTMLButtonElement | null>;
  iconsOnly: boolean;
  narrow: boolean;
  drawer: boolean;
  onDrawerChange: (open: boolean) => void;
  workflowsExpanded: boolean;
  onToggleWorkflows: () => void;
  onToggleSidebar: () => void;
  onPreviewSidebarCollapsed: (collapsed: boolean) => void;
  onCommitSidebarDrag: (collapsed: boolean) => void;
  onOpenWorkflow: (id: string) => void;
  onMoveWorkflow: (id: string, to: number) => void;
  onNewWorkflow: (trigger: HTMLElement | null) => void;
  onDeleteWorkflow: (workflow: Resource<Workflow>, trigger: HTMLElement | null) => void;
  onPage: (view: ProjectPageView) => void;
  closing: boolean;
  onSettings: (trigger: HTMLButtonElement | null) => void;
  onCloseProject: (trigger: HTMLButtonElement | null) => void;
};

function RunStatusIcon({ status }: { status?: string }) {
  return status === 'waiting' || status === 'paused' || status === 'pausing' || status === 'cancelling' ? (
    <HourglassIcon aria-hidden="true" />
  ) : (
    <RefreshCwIcon aria-hidden="true" />
  );
}

function SidebarBody({
  project,
  workflows,
  activeId,
  view,
  bindings,
  editorStates,
  locked,
  sidebarToggleRef,
  iconsOnly,
  hideCollapse,
  showWorkflows,
  onToggleWorkflows,
  onToggleSidebar,
  onOpenWorkflow,
  onMoveWorkflow,
  onNewWorkflow,
  onDeleteWorkflow,
  onPage,
  closing,
  onSettings,
  onCloseProject,
}: Omit<
  Props,
  | 'sidebarRef'
  | 'narrow'
  | 'drawer'
  | 'onDrawerChange'
  | 'workflowsExpanded'
  | 'onPreviewSidebarCollapsed'
  | 'onCommitSidebarDrag'
> & { showWorkflows: boolean; hideCollapse?: boolean }) {
  const [toggleHot, setToggleHot] = useState(false);
  return (
    <>
      <SidebarHeader className="studio-side-head relative flex min-w-0 flex-none flex-row items-center gap-2.5 px-3 py-2.5">
        <span
          className={cn(
            'proj-brand-mark grid size-8 flex-none place-items-center rounded-md bg-brand-soft text-brand inset-ring-1 inset-ring-brand-line',
            iconsOnly && toggleHot && 'invisible',
          )}
        >
          <WorkflowIcon aria-hidden="true" className="size-4" />
        </span>
        {!iconsOnly && (
          <span className="studio-wordmark flex min-w-0 flex-1 flex-col overflow-hidden leading-tight whitespace-nowrap">
            <span className="truncate text-sm leading-4 font-semibold tracking-[0.02em]">织序</span>
            <span className="truncate text-[10px] leading-3 font-semibold tracking-[0.16em] text-muted-foreground">
              WEAVE
            </span>
          </span>
        )}
        {!iconsOnly && !hideCollapse ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  ref={sidebarToggleRef}
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="studio-collapse ml-auto flex-none rounded-md text-muted-foreground transition-none hover:bg-accent hover:text-foreground aria-expanded:bg-transparent"
                  aria-label="收起侧栏"
                  aria-expanded
                  aria-controls="studio-navigation"
                  onClick={onToggleSidebar}
                />
              }
            >
              <PanelLeftIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>收起侧栏</TooltipContent>
          </Tooltip>
        ) : iconsOnly ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  ref={sidebarToggleRef}
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="studio-collapse absolute top-2.5 left-3 size-8 flex-none rounded-md text-muted-foreground opacity-0 transition-none hover:bg-accent hover:text-foreground hover:opacity-100 focus-visible:opacity-100"
                  aria-label="展开侧栏"
                  aria-expanded={false}
                  aria-controls="studio-navigation"
                  onClick={onToggleSidebar}
                  onMouseEnter={() => setToggleHot(true)}
                  onMouseLeave={() => setToggleHot(false)}
                  onFocus={() => setToggleHot(true)}
                  onBlur={() => setToggleHot(false)}
                />
              }
            >
              <PanelLeftIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>展开侧栏</TooltipContent>
          </Tooltip>
        ) : null}
      </SidebarHeader>
      <SidebarContent className="studio-nav min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto px-2 pt-1.5 pb-2.5">
        <SidebarGroup className="p-0">
          <SidebarMenu className="gap-0.5">
            <SidebarMenuItem>
              <SidebarMenuButton
                type="button"
                isActive={!showWorkflows && view === 'workflow'}
                aria-label="工作流分组"
                aria-expanded={showWorkflows}
                aria-controls={!iconsOnly && project ? 'studio-workflows' : undefined}
                aria-current={!showWorkflows && view === 'workflow' ? 'page' : undefined}
                tooltip={iconsOnly ? '工作流' : undefined}
                onClick={onToggleWorkflows}
                className={navItemClass}
              >
                <WorkflowIcon aria-hidden="true" />
                {!iconsOnly && (
                  <>
                    <span className="studio-nav-label min-w-0 flex-1 truncate">工作流</span>
                    {project && (
                      <CountBadge className="studio-count">
                        {project.workflows.length}
                      </CountBadge>
                    )}
                    <span
                      className={cn(
                        'studio-workflow-arrow flex flex-none text-muted-foreground transition-transform duration-200',
                        !showWorkflows && '-rotate-90',
                      )}
                    >
                      <ChevronDownIcon aria-hidden="true" />
                    </span>
                  </>
                )}
              </SidebarMenuButton>
              {!iconsOnly && project && (
                <div
                  className={cn(
                    'studio-workflow-group ml-[18px] grid border-l border-sidebar-border pl-2 transition-[grid-template-rows,margin-bottom] duration-200 ease-[cubic-bezier(0.22,0.61,0.36,1)] motion-reduce:transition-none',
                    showWorkflows ? 'mb-1 grid-rows-[1fr]' : 'mb-0 grid-rows-[0fr]',
                  )}
                  id="studio-workflows"
                  data-collapsed={!showWorkflows}
                  inert={!showWorkflows}
                >
                  <div
                    className={cn(
                      'studio-workflow-list flex min-h-0 min-w-0 flex-col gap-0.5 overflow-clip',
                      workflows.length > 0 && 'is-sortable',
                    )}
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      className="studio-workflow-link is-new h-7 w-full min-w-0 justify-start gap-2 rounded-xl px-2.5 py-0 text-left text-xs font-normal text-primary hover:bg-sidebar-accent hover:text-primary"
                      onClick={(event) => onNewWorkflow(event.currentTarget)}
                    >
                      <span className="studio-workflow-name min-w-0 flex-1 truncate">新建工作流</span>
                      <PlusIcon aria-hidden="true" />
                    </Button>
                    {workflows.map((workflow, index) => {
                      const active = workflow.id === activeId && view === 'workflow';
                      const name = editorStates[workflow.id]?.draft.name ?? workflow.value.name;
                      const badge = workflowRunBadge(
                        project.runs,
                        workflow.id,
                        bindings[workflow.id] ? { runId: bindings[workflow.id] } : undefined,
                      );
                      const dirty = !!editorStates[workflow.id]?.dirty;
                      const badgeText = workflowRunBadgeText(badge);
                      const deleteDisabled =
                        !!editorStates[workflow.id]?.busy ||
                        badge.active ||
                        (workflow.id === activeId && locked);
                      return (
                        <div
                          key={workflow.id}
                          className={cn(
                            'studio-workflow-row group/row relative flex items-center gap-0.5 rounded-xl transition-[transform,background-color,border-color,box-shadow] duration-150 hover:bg-sidebar-accent motion-reduce:transition-none [.is-sorting_&.is-dragging]:z-[1] [.is-sorting_&.is-dragging]:rounded-xl [.is-sorting_&.is-dragging]:bg-card [.is-sorting_&.is-dragging]:shadow-md',
                            active && 'bg-primary/10 hover:bg-primary/10',
                          )}
                        >
                          <Button
                            type="button"
                            variant="ghost"
                            aria-current={active ? 'page' : undefined}
                            title={name + (badge.pending ? ' · ' + badgeText : '')}
                            onClick={() => onOpenWorkflow(workflow.id)}
                            className={cn(workflowLinkClass, active && 'is-active')}
                          >
                            <span className="studio-workflow-name min-w-0 flex-1 truncate">{name}</span>
                            {badge.pending > 0 && (
                              <CountBadge
                                tone="primary"
                                className="studio-tab-pending ml-0.5"
                                aria-label={badgeText}
                              >
                                {badge.pending}
                              </CountBadge>
                            )}
                            {badge.active && (
                              <span
                                className={cn(
                                  'studio-workflow-status is-' + (badge.status ?? 'running'),
                                  badge.status === 'waiting' ||
                                    badge.status === 'paused' ||
                                    badge.status === 'pausing' ||
                                    badge.status === 'cancelling'
                                    ? 'text-warning'
                                    : 'text-primary',
                                  'ml-0.5 inline-flex flex-none items-center',
                                )}
                                title={badgeText}
                                aria-label={badgeText}
                              >
                                <RunStatusIcon status={badge.status} />
                              </span>
                            )}
                            {dirty && (
                              <span
                                className="studio-dirty-dot size-1.5 flex-none rounded-full bg-warning"
                                aria-label="有未保存的更改"
                              />
                            )}
                          </Button>
                          {workflows.length > 1 && (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    className="studio-icon-btn studio-workflow-grip size-7 flex-none touch-none text-muted-foreground transition-colors opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 hover:bg-accent hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 [.is-dragging_&]:pointer-events-auto [.is-dragging_&]:opacity-100 [pointer-events:none] pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
                                    aria-label={`排序工作流：${name}`}
                                    onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) =>
                                      startSortDrag(event, (to) => onMoveWorkflow(workflow.id, to), true)
                                    }
                                    onKeyDown={(event) => {
                                      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                                      event.preventDefault();
                                      onMoveWorkflow(
                                        workflow.id,
                                        index + (event.key === 'ArrowUp' ? -1 : 1),
                                      );
                                    }}
                                  />
                                }
                              >
                                <GripVerticalIcon aria-hidden="true" />
                              </TooltipTrigger>
                              <TooltipContent>拖动排序，或使用上下方向键</TooltipContent>
                            </Tooltip>
                          )}
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  className="studio-icon-btn studio-workflow-delete size-7 flex-none text-muted-foreground transition-colors opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 hover:bg-accent hover:text-destructive focus-visible:pointer-events-auto focus-visible:opacity-100 [pointer-events:none] pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
                                  aria-label={`删除工作流：${name}`}
                                  disabled={deleteDisabled}
                                  onClick={(event) => onDeleteWorkflow(workflow, event.currentTarget)}
                                />
                              }
                            >
                              <Trash2Icon aria-hidden="true" />
                            </TooltipTrigger>
                            <TooltipContent>删除工作流：{name}</TooltipContent>
                          </Tooltip>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
        <SidebarGroup className="p-0">
          <SidebarGroupLabel
            className={cn('h-7 px-2.5 text-xs font-medium text-muted-foreground', iconsOnly && 'invisible')}
            aria-hidden={iconsOnly || undefined}
          >
            资源
          </SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {navItems.map((item) => {
                const NavIcon = item.icon;
                const current = view === item.view;
                return (
                  <SidebarMenuItem key={item.view}>
                    <SidebarMenuButton
                      type="button"
                      isActive={current}
                      aria-label={iconsOnly ? item.label : undefined}
                      aria-current={current ? 'page' : undefined}
                      tooltip={item.label}
                      onClick={() => onPage(item.view)}
                      className={navItemClass}
                    >
                      <NavIcon aria-hidden="true" />
                      {!iconsOnly && (
                        <span className="studio-nav-label min-w-0 flex-1 truncate">{item.label}</span>
                      )}
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="flex-none p-2">
        <ProjectMenu
          project={project}
          iconsOnly={iconsOnly}
          closing={closing}
          onSettings={onSettings}
          onCloseProject={onCloseProject}
        />
      </SidebarFooter>
    </>
  );
}

export default function WorkbenchSidebar(props: Props) {
  const {
    project,
    workflows,
    activeId,
    view,
    bindings,
    editorStates,
    locked,
    sidebarRef,
    sidebarToggleRef,
    iconsOnly,
    narrow,
    drawer,
    onDrawerChange,
    workflowsExpanded,
    onToggleWorkflows,
    onToggleSidebar,
    onPreviewSidebarCollapsed,
    onCommitSidebarDrag,
    onOpenWorkflow,
    onMoveWorkflow,
    onNewWorkflow,
    onDeleteWorkflow,
    onPage,
    closing,
    onSettings,
    onCloseProject,
  } = props;
  const showWorkflows = !iconsOnly && workflowsExpanded;
  const bodyProps = {
    project,
    workflows,
    activeId,
    view,
    bindings,
    editorStates,
    locked,
    sidebarToggleRef,
    iconsOnly,
    hideCollapse: narrow,
    showWorkflows,
    onToggleWorkflows,
    onToggleSidebar,
    onOpenWorkflow,
    onMoveWorkflow,
    onNewWorkflow,
    onDeleteWorkflow,
    onPage,
    closing,
    onSettings,
    onCloseProject,
  };

  if (narrow) {
    return (
      <Sheet open={drawer} onOpenChange={onDrawerChange}>
        <SheetContent
          side="left"
          showCloseButton={false}
          className="w-[min(288px,86vw)] max-w-[min(288px,86vw)] gap-0 border-r border-sidebar-border bg-sidebar p-0 text-sidebar-foreground data-[side=left]:w-[min(288px,86vw)] data-[side=left]:sm:max-w-[min(288px,86vw)]"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>工作区导航</SheetTitle>
            <SheetDescription>工作台导航与工作流列表</SheetDescription>
          </SheetHeader>
          <div className="flex h-full min-h-0 w-full flex-col">
            <SidebarBody {...bodyProps} />
          </div>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <>
      <aside
        ref={sidebarRef}
        className="studio-sidebar group relative z-20 flex h-dvh w-[var(--studio-side-width,228px)] min-w-0 flex-none flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-200 ease-[cubic-bezier(0.22,0.61,0.36,1)] data-[collapsed=true]:w-14 [&:has(.studio-side-resize[data-resizing])]:transition-none motion-reduce:transition-none"
        id="studio-sidebar"
        data-collapsed={iconsOnly ? 'true' : 'false'}
        data-open="false"
        aria-label="工作区导航"
      >
        <SidebarBody {...bodyProps} />
        {!narrow && (
          <SidebarResize
            sidebarRef={sidebarRef}
            collapsed={iconsOnly}
            onPreview={onPreviewSidebarCollapsed}
            onCommit={onCommitSidebarDrag}
          />
        )}
      </aside>
    </>
  );
}

function SidebarResize({
  sidebarRef,
  collapsed,
  onPreview,
  onCommit,
}: {
  sidebarRef: RefObject<HTMLElement | null>;
  collapsed: boolean;
  onPreview: (collapsed: boolean) => void;
  onCommit: (collapsed: boolean) => void;
}) {
  const { handleRef, handleProps } = usePanelResize({
    axis: 'horizontal',
    side: 'right',
    panel: sidebarRef,
    min: 180,
    max: 360,
    widthProperty: '--studio-side-width',
    collapse: { collapsed, onPreview, onCommit },
  });
  return (
    <PanelSeparator
      axis="horizontal"
      label="调整侧栏宽度"
      controls="studio-sidebar"
      className="studio-side-resize right-[-4px] focus:outline-none forced-colors:focus-visible:outline-1"
      handleRef={handleRef}
      {...handleProps}
    />
  );
}
