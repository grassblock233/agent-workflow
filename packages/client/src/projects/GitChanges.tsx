import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { cn } from 'cn';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from '@/components/ui/empty';
import { Item, ItemContent, ItemGroup, ItemMedia } from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import {
  gitCodeLabel,
  gitCodes,
  gitMarker,
  gitStatusLabel,
  workspaceApi,
  type GitChange,
  type GitChanges as GitChangesData,
} from '../api/workspace';
import type { RequestError } from '../api';

export type GitChangesProps = {
  projectId: string;
  /** 页签是否可见；不可见时不轮询，切回可见时立即刷新。 */
  active: boolean;
  /** 由外部触发刷新（例如运行结束或手动刷新令牌）；值变化即刷新。 */
  refreshKey?: number;
};

export const GIT_CHANGES_POLL_MS = 5000;

type GitFailure = { code?: string; message: string };

function errorDetail(message: string): string {
  return message.replace(/^[A-Z][A-Z0-9_]{2,}\s+/, '').trim();
}

function describeGitError(error: GitFailure): string {
  const detail = errorDetail(error.message);
  switch (error.code) {
    case 'PROJECT_NOT_FOUND':
    case 'PROJECT_DIRECTORY_INVALID':
    case 'WORKSPACE_REVOKED':
      return '工程已关闭或目录不可用，无法读取 Git 变更。';
    case 'GIT_UNAVAILABLE':
      return '当前宿主未找到 Git，无法读取变更。';
    case 'REPOSITORY_UNAVAILABLE':
      return 'Git 仓库不可用或无法读取，请检查仓库后重试。';
    case 'GIT_CHANGES_FAILED':
      return '读取 Git 变更失败，请检查仓库权限后重试。' + (detail ? '（' + detail + '）' : '');
    case 'NETWORK_UNAVAILABLE':
      return '无法连接本机服务，请稍后重试。';
    default:
      return detail || error.message || '读取 Git 变更失败。';
  }
}

type BadgeVariant = NonNullable<ComponentProps<typeof Badge>['variant']>;

const statusVariant: Record<GitChange['status'], BadgeVariant> = {
  modified: 'warning',
  added: 'success',
  deleted: 'destructive',
  renamed: 'info',
  copied: 'info',
  typechange: 'warning',
  untracked: 'secondary',
  conflict: 'destructive',
};

function ChangeCodes({ change }: { change: GitChange }) {
  const codes = gitCodes(change);
  if (change.status === 'conflict') {
    return (
      <span className="weave-git-codes inline-flex shrink-0 gap-1" aria-label="冲突">
        <Badge variant="outline" className="weave-git-code font-mono" title="冲突">
          U
        </Badge>
      </span>
    );
  }
  if (change.status === 'untracked') {
    return (
      <span className="weave-git-codes inline-flex shrink-0 gap-1" aria-label="未跟踪">
        <Badge variant="outline" className="weave-git-code font-mono" title="未跟踪">
          ?
        </Badge>
      </span>
    );
  }
  return (
    <span className="weave-git-codes inline-flex shrink-0 gap-1">
      {codes.staged ? (
        <Badge variant="outline" className="weave-git-code font-mono" title={'暂存区 · ' + gitCodeLabel(codes.staged)}>
          {codes.staged}
        </Badge>
      ) : null}
      {codes.unstaged ? (
        <Badge variant="outline" className="weave-git-code font-mono" title={'工作区 · ' + gitCodeLabel(codes.unstaged)}>
          {codes.unstaged}
        </Badge>
      ) : null}
    </span>
  );
}

function ChangePath({ change }: { change: GitChange }) {
  if (!change.originalPath) return <span className="weave-git-path min-w-0 flex-1 font-mono wrap-anywhere">{change.path}</span>;
  return (
    <span className="weave-git-path min-w-0 flex-1 font-mono wrap-anywhere">
      <span className="weave-git-old opacity-70 line-through">{change.originalPath}</span>
      <span className="weave-git-arrow px-0.5 opacity-60" aria-hidden="true">
        →
      </span>
      <span className="weave-git-new">{change.path}</span>
    </span>
  );
}

/**
 * 只读 Git 变更清单。首次打开、切回前台、手动刷新、运行结束（refreshKey）时更新；
 * 页签可见期间周期刷新；并发请求合并，切换工程后丢弃错位响应。
 * 这里不提供暂存、提交或任何写入入口。
 */
export default function GitChanges({ projectId, active, refreshKey }: GitChangesProps) {
  const [data, setData] = useState<GitChangesData | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<GitFailure | undefined>(undefined);
  const [stale, setStale] = useState(false);

  const projectRef = useRef(projectId);
  const dataRef = useRef<GitChangesData | undefined>(undefined);
  const generationRef = useRef(0);
  const tokenRef = useRef(0);
  const inFlightRef = useRef(false);
  const pendingRef = useRef(false);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const mountedRef = useRef(true);
  projectRef.current = projectId;
  dataRef.current = data;

  const load = useCallback(() => {
    if (!mountedRef.current) return;
    if (inFlightRef.current) {
      // 并发刷新合并为一次尾随刷新；不叠加在途请求。
      pendingRef.current = true;
      return;
    }
    const target = projectRef.current;
    const generation = generationRef.current;
    const token = ++tokenRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;
    setRefreshing(true);
    workspaceApi.gitChanges(target, controller.signal).then(
      (result) => {
        if (
          !mountedRef.current ||
          generation !== generationRef.current ||
          target !== projectRef.current ||
          token !== tokenRef.current ||
          controller.signal.aborted
        )
          return;
        setData(result);
        setError(undefined);
        setStale(false);
        setLoading(false);
      },
      (reason: unknown) => {
        if (
          !mountedRef.current ||
          generation !== generationRef.current ||
          target !== projectRef.current ||
          token !== tokenRef.current ||
          controller.signal.aborted
        )
          return;
        const failure = reason as RequestError;
        setError({
          ...(typeof failure?.code === 'string' ? { code: failure.code } : {}),
          message: failure?.message || '读取 Git 变更失败',
        });
        setStale(Boolean(dataRef.current));
        setLoading(false);
      },
    ).finally(() => {
      if (
        !mountedRef.current ||
        generation !== generationRef.current ||
        target !== projectRef.current ||
        token !== tokenRef.current
      )
        return;
      inFlightRef.current = false;
      setRefreshing(false);
      if (pendingRef.current) {
        pendingRef.current = false;
        load();
      }
    });
  }, []);

  // 切换工程：立刻清空旧工程展示，中止旧请求并让旧响应失效。
  useEffect(() => {
    generationRef.current += 1;
    tokenRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = undefined;
    inFlightRef.current = false;
    pendingRef.current = false;
    setData(undefined);
    setError(undefined);
    setStale(false);
    setLoading(true);
    setRefreshing(false);
  }, [projectId]);

  // 首次打开、切回可见、运行结束或外部刷新令牌变化时立即读取。
  useEffect(() => {
    if (!active) return;
    load();
  }, [active, projectId, refreshKey, load]);

  // 页签可见期间周期刷新。
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => load(), GIT_CHANGES_POLL_MS);
    return () => clearInterval(timer);
  }, [active, projectId, load]);

  // 切回前台（窗口聚焦或页面重新可见）时刷新。
  useEffect(() => {
    if (!active) return;
    const refresh = () => {
      if (document.visibilityState === 'visible') load();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active, projectId, load]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = undefined;
    };
  }, []);

  const changes = data?.changes ?? [];
  const count = changes.length;
  const showStale = Boolean(stale && data);
  const errorText = error ? describeGitError(error) : '';
  const emptyText =
    data?.status === 'missing'
      ? '该目录未检测到 Git 仓库'
      : '当前目录没有文件变更';

  return (
    <section
      className="weave-git-changes flex h-full min-h-0 flex-col gap-2 text-[12.5px] text-foreground"
      aria-label="Git 变更"
    >
      <div className="weave-git-head flex flex-none items-center justify-between gap-2">
        <h3 className="weave-git-title m-0 flex flex-wrap items-center gap-1.5 text-sm font-semibold">
          Git 变更
          {data && data.status !== 'missing' ? (
            <Badge
              variant="secondary"
              className="weave-git-count font-normal"
              aria-label={count + ' 项变更'}
            >
              {count}
            </Badge>
          ) : null}
          {showStale && stale ? (
            <Badge variant="warning" className="weave-git-stale">未刷新</Badge>
          ) : null}
        </h3>
        <div className="weave-git-actions flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="weave-git-refresh"
            onClick={() => load()}
            disabled={refreshing}
            aria-busy={refreshing}
            aria-label="刷新 Git 变更"
          >
            {refreshing && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {refreshing ? '刷新中…' : '刷新'}
          </Button>
        </div>
      </div>

      {error ? (
        <Alert
          variant={data ? 'warning' : 'destructive'}
          className={cn('weave-git-banner flex-none', data && 'is-info')}
        >
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="min-w-0 wrap-anywhere">
              {data ? '刷新失败：' + errorText : errorText}
              {data ? ' 当前显示上次结果。' : ''}
            </span>
            <Button type="button" variant="outline" size="xs" className="weave-git-retry" onClick={() => load()}>
              重试
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="weave-git-body min-h-0 flex-1 overflow-auto">
        {loading && !data ? (
          <Empty className="weave-git-empty" role="status">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Spinner />
              </EmptyMedia>
              <EmptyDescription>正在读取 Git 变更…</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}

        {!loading && data?.status === 'missing' ? (
          <Empty className="weave-git-empty" role="status">
            <EmptyHeader>
              <EmptyDescription>
                {emptyText}
                <span className="mt-1 block text-xs text-muted-foreground">
                  在工程目录初始化 Git 仓库后，这里会列出尚未提交的变更。
                </span>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}

        {data && data.status !== 'missing' && count === 0 ? (
          <Empty className="weave-git-empty" role="status">
            <EmptyHeader>
              <EmptyDescription>
                {emptyText}
                {data.status === 'unborn' ? (
                  <span className="mt-1 block text-xs text-muted-foreground">仓库暂无首次提交。</span>
                ) : null}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}

        {data && data.status !== 'missing' && count > 0 ? (
          <>
            {data.status === 'unborn' ? (
              <p className="weave-git-foot m-0 py-1.5 text-xs text-muted-foreground">
                仓库暂无首次提交，以下为已暂存和未跟踪文件。
              </p>
            ) : null}
            <ItemGroup className="weave-git-list divide-y divide-border/70" aria-label="工程目录内的 Git 变更">
              {changes.map((change) => (
                <Item
                  key={change.path}
                  size="sm"
                  className="weave-git-row flex min-w-0 items-baseline gap-2 rounded-none border-0 px-1 py-1.5"
                  data-status={change.status}
                >
                  <ItemMedia className="weave-git-marker shrink-0 self-baseline text-center font-mono font-bold">
                    <span aria-hidden="true">{gitMarker(change)}</span>
                  </ItemMedia>
                  <ItemContent className="min-w-0 flex-row flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <ChangeCodes change={change} />
                    <ChangePath change={change} />
                    <Badge
                      variant={statusVariant[change.status] ?? 'secondary'}
                      className="weave-git-status shrink-0 self-center font-normal"
                    >
                      {gitStatusLabel(change.status)}
                    </Badge>
                  </ItemContent>
                </Item>
              ))}
            </ItemGroup>
            {data.truncated ? (
              <p className="weave-git-foot m-0 py-1.5 text-xs text-muted-foreground">
                变更过多，仅显示前 {count} 项。
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}
