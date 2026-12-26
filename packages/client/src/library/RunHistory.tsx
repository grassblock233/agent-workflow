import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectRun } from '@weave/contracts';
import {
  ChevronRightIcon,
  CircleCheckIcon,
  CircleStopIcon,
  HistoryIcon,
  RefreshCwIcon,
  SearchIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemContent, ItemMedia } from '@/components/ui/item';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { status } from '../api/index';
import { projects } from '../api/projects';
import { formatDateTime, formatOpenedAt, simpleError } from '../projects/logic';
import { isActiveRunStatus, isLiveRootRun } from '../projects/runBinding';
import {
  filterRuns,
  filterRunsByWorkflow,
  historyWorkflowOptions,
  pendingTotal,
  runStatusGroup,
  searchRunHistory,
  type RunFilter,
} from './logic';

const runIcons: Record<Exclude<RunFilter, 'all'>, LucideIcon> = {
  active: HistoryIcon,
  completed: CircleCheckIcon,
  failed: TriangleAlertIcon,
  cancelled: CircleStopIcon,
};

const filters: { id: RunFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '记录时未结束' },
  { id: 'completed', label: '已完成' },
  { id: 'failed', label: '失败或阻塞' },
  { id: 'cancelled', label: '已取消' },
];

/**
 * Ended local runs and project mirrors. Active local runs stay on their workflow tab; opening a
 * history entry always enters the read-only snapshot in the same canvas.
 */
export default function RunHistory({
  projectId,
  workflowNames,
  onOpenRun,
  onOpenWorkflow,
}: {
  projectId: string;
  workflowNames: ReadonlyMap<string, string>;
  onOpenRun: (runId: string) => void;
  onOpenWorkflow?: () => void;
}) {
  const [runs, setRuns] = useState<ProjectRun[]>();
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<RunFilter>('all');
  const [workflow, setWorkflow] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);

  const pendingLoad = useRef<AbortController | null>(null);
  const load = useCallback(async (background = false) => {
    if (background && pendingLoad.current) return;
    pendingLoad.current?.abort();
    const controller = new AbortController();
    pendingLoad.current = controller;
    if (!background) setLoading(true);
    try {
      const list = await projects.runs(projectId, controller.signal);
      if (controller.signal.aborted) return;
      setRuns(list);
      setError('');
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(simpleError(failure, '无法读取运行历史，请重试。'));
    } finally {
      if (pendingLoad.current === controller) {
        pendingLoad.current = null;
        setLoading(false);
      }
    }
  }, [projectId]);

  useEffect(() => {
    setRuns(undefined);
    setQuery('');
    setError('');
    setWorkflow('');
    setFilter('all');
    void load();
    return () => {
      pendingLoad.current?.abort();
      pendingLoad.current = null;
    };
  }, [load]);

  // Mirrors can still record a non-terminal status; poll while any listed run may still change.
  const hasRecordedActive = !!runs?.some(
    (run) => isActiveRunStatus(run.status),
  );
  useEffect(() => {
    if (!hasRecordedActive) return;
    const timer = window.setInterval(() => void load(true), 5000);
    return () => window.clearInterval(timer);
  }, [hasRecordedActive, load]);

  const history = (runs ?? []).filter((run) => !isLiveRootRun(run));
  const options = historyWorkflowOptions(workflowNames, history);
  const selectedWorkflow = options.has(workflow) ? workflow : '';
  const scoped = searchRunHistory(filterRunsByWorkflow(history, selectedWorkflow), workflowNames, query);
  const visible = filterRuns(scoped, filter);
  const pending = pendingTotal(visible);
  const count = (id: RunFilter) =>
    id === 'all' ? scoped.length : scoped.filter((run) => runStatusGroup(run.status) === id).length;
  const activeHidden = (runs ?? []).filter((run) => isLiveRootRun(run)).length;
  const workflowItems = [
    { value: '', label: '全部工作流' },
    ...Array.from(options, ([id, name]) => ({ value: id, label: name })),
  ];

  return (
    <div className="lib-page flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto bg-background p-5 text-foreground sm:px-8 sm:py-7">
      <div className="mx-auto flex w-full max-w-[1180px] shrink-0 flex-col gap-4">
        <header className="lib-head flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1 basis-[420px]">
            <h1 className="text-2xl font-semibold tracking-tight">运行历史</h1>
            <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
              打开已结束的本机运行或工程镜像记录，在运行历史中查看当时的只读快照（节点状态、过程、交付与问题）。进行中的运行从左侧工作流标签进入。
            </p>
          </div>
        </header>
        {error && (
          <Alert variant="destructive">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 wrap-anywhere">{error}</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
                重试
              </Button>
            </AlertDescription>
          </Alert>
        )}
        <ToggleGroup
          aria-label="按状态过滤运行"
          multiple={false}
          value={[filter]}
          onValueChange={(values) => {
            const next = values[0] as RunFilter | undefined;
            if (next) setFilter(next);
          }}
          variant="outline"
          size="sm"
          spacing={2}
          className="flex flex-wrap"
        >
          {filters.map((item) => (
            <ToggleGroupItem
              key={item.id}
              value={item.id}
              className="gap-1.5 aria-pressed:bg-foreground aria-pressed:text-background aria-pressed:hover:bg-foreground aria-pressed:hover:text-background"
            >
              {item.label}
              <Badge variant="secondary" className="h-4 rounded-full px-1.5 text-[11px] tabular-nums">
                {count(item.id)}
              </Badge>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="lib-toolbar lib-run-toolbar flex flex-wrap items-center gap-2">
          <InputGroup className="max-w-sm flex-1 basis-56">
            <InputGroupAddon align="inline-start">
              <SearchIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              aria-label="搜索运行历史"
              placeholder="工作流名称、标题或 ID"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </InputGroup>
          {options.size > 0 && (
            <Field orientation="horizontal" className="lib-workflow-filter w-auto gap-1.5">
              <FieldLabel htmlFor="run-history-workflow" className="text-xs text-muted-foreground">
                工作流
              </FieldLabel>
              <Select
                items={workflowItems}
                value={selectedWorkflow}
                onValueChange={(value) => setWorkflow(typeof value === 'string' ? value : '')}
              >
                <SelectTrigger id="run-history-workflow" size="sm" className="w-52">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false} side="bottom">
                  <SelectGroup>
                    {workflowItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          )}
          {pending > 0 && (
            <Badge variant="warning">
              <HistoryIcon aria-hidden="true" />
              记录时有 {pending} 项待处理
            </Badge>
          )}
          {activeHidden > 0 && (
            <span className="text-xs text-muted-foreground">
              另有 {activeHidden} 条进行中的运行，可从工作流标签查看。
            </span>
          )}
          <div className="lib-head-actions ml-auto flex items-center gap-2">
            <Button type="button" variant="outline" disabled={loading} onClick={() => void load()}>
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
              刷新
            </Button>
          </div>
        </div>
        {loading && !runs && !error && (
          <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner aria-hidden="true" />正在读取运行历史…
          </div>
        )}
        {runs && visible.length ? (
          <ul className="lib-run-list flex flex-col overflow-hidden rounded-[min(var(--radius-4xl),24px)] bg-card shadow-sm ring-1 ring-foreground/5">
            {visible.map((run) => {
              const group = runStatusGroup(run.status);
              const problem =
                run.status === 'failed' || run.status === 'blocked' || run.status === 'cancelled';
              const RunIcon = runIcons[group];
              return (
                <li
                  key={run.id}
                  className="lib-row block list-none border-t border-border first:border-t-0"
                >
                  <Item
                    render={
                      <button
                        type="button"
                        className="lib-run-open w-full text-left"
                        onClick={() => onOpenRun(run.id)}
                      />
                    }
                    variant="interactive"
                    size="sm"
                    className="w-full flex-nowrap items-center gap-3 rounded-none px-4 py-3.5"
                  >
                    <ItemMedia
                      variant="icon"
                      className={cn(
                        'lib-run-dot size-8 rounded-xl bg-muted text-muted-foreground',
                        group === 'active' && 'is-active text-primary',
                        group === 'completed' && 'is-completed text-success',
                        group === 'failed' && 'is-failed text-warning',
                        group === 'cancelled' && 'is-cancelled',
                      )}
                    >
                      <RunIcon aria-hidden="true" />
                    </ItemMedia>
                    <ItemContent className="lib-row-main min-w-0 flex-1 gap-1">
                      <div className="lib-row-title flex flex-wrap items-center gap-1.5">
                        <strong className="min-w-0 text-sm font-semibold wrap-anywhere">
                          {workflowNames.get(run.workflowId) ?? run.title}
                        </strong>
                        <Badge variant={problem ? 'warning' : 'secondary'}>
                          记录时 {status(run.status)}
                        </Badge>
                        {run.pending > 0 && (
                          <Badge variant="warning">记录时待处理 {run.pending}</Badge>
                        )}
                      </div>
                      <small className="wrap-anywhere text-xs text-muted-foreground">
                        创建 {formatDateTime(run.createdAt)} · 更新 {formatOpenedAt(run.updatedAt)}
                        {' · 运行 ID ' + run.id}
                        {workflowNames.has(run.workflowId)
                          ? run.title !== workflowNames.get(run.workflowId) && ` · 运行时标题 ${run.title}`
                          : ` · 工作流 ${run.workflowId}`}
                      </small>
                    </ItemContent>
                    <ChevronRightIcon
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  </Item>
                </li>
              );
            })}
          </ul>
        ) : runs && !visible.length ? (
          <Empty className="lib-empty text-foreground">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <HistoryIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>
                {history.length
                  ? '当前过滤条件下没有运行'
                  : activeHidden
                    ? '运行结束后会显示在这里'
                    : '还没有运行记录'}
              </EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              {history.length ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setFilter('all');
                    setWorkflow('');
                    setQuery('');
                  }}
                >
                  查看全部
                </Button>
              ) : (
                onOpenWorkflow && (
                  <Button type="button" onClick={onOpenWorkflow}>
                    返回工作流
                  </Button>
                )
              )}
            </EmptyContent>
          </Empty>
        ) : null}
      </div>
    </div>
  );
}
