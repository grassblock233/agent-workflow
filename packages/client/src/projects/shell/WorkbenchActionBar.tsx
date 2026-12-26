import type { RefObject } from 'react';
import type { Resource, Workflow } from '@weave/contracts';
import {
  ArrowLeftIcon,
  CheckIcon,
  CircleStopIcon,
  CopyIcon,
  HourglassIcon,
  LayoutTemplateIcon,
  ListIcon,
  LockIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SquarePenIcon,
  Trash2Icon,
  TriangleAlertIcon,
  Undo2Icon,
  Redo2Icon,
  XIcon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from 'cn';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import type { EditorState } from '../../workflow/Editor';
import type { RunPhase, WorkbenchMode } from '../runBinding';
import WorkflowTabs, { type WorkflowTabsProps } from './WorkflowTabs';

type Props = {
  activeId?: string;
  activeWorkflow?: Resource<Workflow>;
  activeState?: EditorState;
  locked: boolean;
  expanded: boolean;
  sourceAvailable: boolean;
  mode: WorkbenchMode;
  starting: boolean;
  skillPromptOpen: boolean;
  phase: RunPhase;
  terminating: boolean;
  snapshot: boolean;
  snapshotName: string;
  snapshotStatus?: string;
  snapshotRecordedLive: boolean;
  gitReason?: string;
  gitBusy: boolean;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  tabs: WorkflowTabsProps;
  onToggleOverview: () => void;
  onRename: () => void;
  onCopy: () => void;
  onSaveTemplate: () => void;
  onValidate: () => void;
  onCloseCurrentTab: (trigger: HTMLElement | null) => void;
  onDeleteCurrent: (trigger: HTMLElement | null) => void;
  onUndo: () => void;
  onRedo: () => void;
  onSave: () => void;
  onOpenGitPending: () => void;
  onStart: () => void;
  onCancelRun: () => void;
  onCloseSnapshot: () => void;
};

const actionButtonClass = 'h-8 px-2.5 text-xs';

function phaseLabel(phase: RunPhase): string {
  return phase === 'waiting'
    ? '等待中'
    : phase === 'paused'
      ? '已暂停'
      : phase === 'cancelling'
        ? '终止中'
        : '执行中';
}

function PhaseIcon({ phase }: { phase: RunPhase }) {
  return phase === 'waiting' || phase === 'paused' || phase === 'cancelling' ? (
    <HourglassIcon aria-hidden="true" />
  ) : (
    <RefreshCwIcon aria-hidden="true" />
  );
}

export default function WorkbenchActionBar({
  activeId,
  activeWorkflow,
  activeState,
  locked,
  expanded,
  sourceAvailable,
  mode,
  starting,
  skillPromptOpen,
  phase,
  terminating,
  snapshot,
  snapshotName,
  snapshotStatus,
  snapshotRecordedLive,
  gitReason,
  gitBusy,
  menuButtonRef,
  tabs,
  onToggleOverview,
  onRename,
  onCopy,
  onSaveTemplate,
  onValidate,
  onCloseCurrentTab,
  onDeleteCurrent,
  onUndo,
  onRedo,
  onSave,
  onOpenGitPending,
  onStart,
  onCancelRun,
  onCloseSnapshot,
}: Props) {
  return (
    <div className="studio-actionbar flex flex-none flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-border bg-background px-[clamp(14px,2.2vw,22px)] py-1.5">
      <div className="studio-tabbar flex min-w-0 flex-[1_1_300px] items-center gap-[3px]">
        {!locked && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  ref={menuButtonRef}
                  type="button"
                  variant="outline"
                  size="icon"
                  className="studio-menu-trigger size-8 flex-none justify-center"
                  aria-label="菜单"
                  title="菜单"
                />
              }
            >
              <ListIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="bottom"
              align="start"
              className="w-[min(280px,86vw)] min-w-0"
              aria-label="菜单"
            >
              <DropdownMenuGroup>
                <DropdownMenuItem disabled={!activeWorkflow} onClick={onRename}>
                  <SquarePenIcon aria-hidden="true" />
                  重命名当前工作流
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!activeWorkflow} onClick={onCopy}>
                  <CopyIcon aria-hidden="true" />
                  另存当前工作流为副本
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!activeWorkflow || !activeState || activeState.busy}
                  onClick={onSaveTemplate}
                >
                  <LayoutTemplateIcon aria-hidden="true" />
                  保存为模板
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!activeWorkflow} onClick={onValidate}>
                  <CheckIcon aria-hidden="true" />
                  校验当前工作流
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!activeId}
                  onClick={() => onCloseCurrentTab(menuButtonRef.current)}
                >
                  <XIcon aria-hidden="true" />
                  关闭当前标签
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  disabled={!activeWorkflow || activeState?.busy}
                  onClick={() => onDeleteCurrent(menuButtonRef.current)}
                >
                  <Trash2Icon aria-hidden="true" />
                  删除当前工作流
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <WorkflowTabs {...tabs} />
      </div>
      {(sourceAvailable || expanded) && (
        <Button
          type="button"
          variant="outline"
          className={cn(actionButtonClass, 'aria-pressed:border-primary/40 aria-pressed:bg-primary/10 aria-pressed:text-primary')}
          aria-pressed={!!expanded}
          disabled={mode === 'starting' || !!skillPromptOpen}
          onClick={onToggleOverview}
        >
          工作流全览
        </Button>
      )}
      {mode === 'snapshot' && snapshot ? (
        <div className="studio-actions studio-snapshot-actions ml-auto flex flex-wrap items-center gap-1.5 max-[720px]:ml-0 max-[720px]:justify-start">
          <Badge
            variant="warning"
            role="status"
            className="studio-snapshot-badge pointer-events-none h-8 cursor-default gap-1.5 px-2.5 text-xs font-normal"
          >
            <LockIcon aria-hidden="true" />
            只读快照 · {snapshotRecordedLive ? '记录时状态 ' : ''}
            {snapshotStatus ? snapshotStatus : '读取中'}
          </Badge>
          <Button type="button" variant="outline" className={actionButtonClass} onClick={onCloseSnapshot}>
            <ArrowLeftIcon data-icon="inline-start" aria-hidden="true" />
            返回
          </Button>
        </div>
      ) : mode === 'run' ? (
        <div className="studio-actions studio-run-actions ml-auto flex flex-wrap items-center gap-1.5 max-[720px]:ml-0 max-[720px]:justify-start">
          <Badge
            variant="secondary"
            className="studio-run-mode h-8 gap-1.5 px-2.5 text-xs font-normal"
          >
            <PhaseIcon phase={phase} />
            {phaseLabel(phase)}
          </Badge>
          <Button
            type="button"
            variant="destructive"
            className="studio-terminate h-8 px-2.5 text-xs"
            disabled={!!expanded || terminating}
            title="终止当前工作流的根运行；用户终端与其他工作流不受影响"
            onClick={onCancelRun}
          >
            <CircleStopIcon data-icon="inline-start" aria-hidden="true" />
            {terminating ? '终止中' : '终止'}
          </Button>
        </div>
      ) : (
        <div className="studio-actions ml-auto flex flex-wrap items-center gap-1.5 max-[720px]:ml-0 max-[720px]:justify-start">
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 flex-none justify-center"
            disabled={locked || !activeState || !activeState.canUndo || activeState.busy}
            aria-label="撤销"
            title="撤销（Ctrl / ⌘ + Z）"
            onClick={onUndo}
          >
            <Undo2Icon aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 flex-none justify-center"
            disabled={locked || !activeState || !activeState.canRedo || activeState.busy}
            aria-label="重做"
            title="重做（Ctrl / ⌘ + Shift + Z）"
            onClick={onRedo}
          >
            <Redo2Icon aria-hidden="true" />
          </Button>
          <Button
            type="button"
            className={actionButtonClass}
            disabled={locked || !activeWorkflow || !activeState || activeState.busy}
            title="保存当前工作流"
            onClick={onSave}
          >
            <CheckIcon data-icon="inline-start" aria-hidden="true" />
            {activeState?.dirty ? '保存*' : '保存'}
          </Button>
          {gitReason && (
            <Button
              type="button"
              variant="outline"
              className={actionButtonClass}
              title={gitReason}
              disabled={!!expanded}
              onClick={onOpenGitPending}
            >
              Git 待处理
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            className="studio-run-btn h-8 px-2.5 text-xs"
            disabled={
              locked ||
              !!starting ||
              !!gitReason ||
              gitBusy ||
              !activeWorkflow ||
              !activeState ||
              activeState.busy
            }
            title={
              gitReason ||
              (mode === 'starting'
                ? '正在启动，请等待确认'
                : activeState?.dirty
                  ? '保存当前工作流并运行'
                  : '运行已保存的工作流')
            }
            onClick={onStart}
          >
            {mode === 'starting' ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <PlayIcon data-icon="inline-start" aria-hidden="true" />
            )}
            {mode === 'starting' ? '正在启动…' : activeState?.dirty ? '保存并运行' : '运行'}
          </Button>
        </div>
      )}
    </div>
  );
}
