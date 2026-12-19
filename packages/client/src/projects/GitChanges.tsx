import { useCallback, useEffect, useRef, useState } from 'react';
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

const styles = `
.weave-git-changes { display: flex; flex-direction: column; gap: 8px; min-height: 0; height: 100%; font-size: 12.5px; color: inherit; }
.weave-git-changes :where(button) { font: inherit; color: inherit; }
.weave-git-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none; }
.weave-git-title { margin: 0; font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
.weave-git-count { font-weight: 400; opacity: .65; font-size: 11.5px; }
.weave-git-actions { display: flex; align-items: center; gap: 6px; }
.weave-git-refresh { border: 1px solid var(--border, rgba(127,127,127,.35)); background: var(--surface-2, transparent); border-radius: 6px; padding: 2px 9px; cursor: pointer; line-height: 1.5; }
.weave-git-refresh:hover { background: var(--surface-hover, rgba(127,127,127,.14)); }
.weave-git-refresh:focus-visible, .weave-git-retry:focus-visible { outline: 2px solid var(--focus, #3b82f6); outline-offset: 1px; }
.weave-git-refresh[aria-busy="true"] { opacity: .65; cursor: progress; }
.weave-git-stale { font-size: 11px; padding: 0 5px; border-radius: 999px; border: 1px solid var(--warning, #b45309); color: var(--warning-text, #b45309); white-space: nowrap; }
.weave-git-banner { flex: none; border-radius: 6px; padding: 6px 8px; background: var(--danger-bg, rgba(220,38,38,.1)); border: 1px solid var(--danger-border, rgba(220,38,38,.35)); display: flex; align-items: flex-start; gap: 8px; justify-content: space-between; }
.weave-git-banner.is-info { background: var(--surface-2, rgba(127,127,127,.08)); border-color: var(--border, rgba(127,127,127,.3)); }
.weave-git-banner span { min-width: 0; overflow-wrap: anywhere; }
.weave-git-retry { border: 1px solid currentColor; background: transparent; border-radius: 6px; padding: 1px 8px; cursor: pointer; flex: none; }
.weave-git-body { flex: 1 1 auto; min-height: 0; overflow: auto; }
.weave-git-empty { margin: 0; padding: 14px 4px; opacity: .72; display: flex; flex-direction: column; gap: 4px; }
.weave-git-empty small { opacity: .85; }
.weave-git-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.weave-git-row { display: flex; align-items: baseline; gap: 7px; padding: 5px 4px; border-bottom: 1px solid var(--border-subtle, rgba(127,127,127,.14)); min-width: 0; }
.weave-git-row:last-child { border-bottom: 0; }
.weave-git-marker { flex: none; width: 1.15em; text-align: center; font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-weight: 700; }
.weave-git-row[data-status="modified"] .weave-git-marker { color: var(--git-modified, #b45309); }
.weave-git-row[data-status="added"] .weave-git-marker { color: var(--git-added, #15803d); }
.weave-git-row[data-status="deleted"] .weave-git-marker { color: var(--git-deleted, #b91c1c); }
.weave-git-row[data-status="renamed"] .weave-git-marker, .weave-git-row[data-status="copied"] .weave-git-marker { color: var(--git-renamed, #1d4ed8); }
.weave-git-row[data-status="untracked"] .weave-git-marker { color: var(--git-untracked, #6b7280); }
.weave-git-row[data-status="conflict"] .weave-git-marker { color: var(--git-conflict, #b91c1c); }
.weave-git-codes { flex: none; display: inline-flex; gap: 3px; }
.weave-git-code { font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 10.5px; line-height: 1.45; min-width: 1.35em; text-align: center; padding: 0 3px; border-radius: 4px; border: 1px solid var(--border, rgba(127,127,127,.35)); background: var(--surface-2, transparent); }
.weave-git-path { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; word-break: break-word; font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); unicode-bidi: plaintext; }
.weave-git-old { opacity: .7; text-decoration: line-through; text-decoration-thickness: 1px; }
.weave-git-arrow { opacity: .6; padding: 0 2px; }
.weave-git-status { flex: none; opacity: .78; font-size: 11.5px; white-space: nowrap; }
.weave-git-foot { flex: none; font-size: 11px; opacity: .7; }
@media (prefers-reduced-motion: reduce) { .weave-git-changes * { transition: none !important; animation: none !important; } }
`;

function ChangeCodes({ change }: { change: GitChange }) {
  const codes = gitCodes(change);
  if (change.status === 'conflict') {
    return (
      <span className="weave-git-codes" aria-label="冲突">
        <span className="weave-git-code" title="冲突">
          U
        </span>
      </span>
    );
  }
  if (change.status === 'untracked') {
    return (
      <span className="weave-git-codes" aria-label="未跟踪">
        <span className="weave-git-code" title="未跟踪">
          ?
        </span>
      </span>
    );
  }
  return (
    <span className="weave-git-codes">
      {codes.staged ? (
        <span className="weave-git-code" title={'暂存区 · ' + gitCodeLabel(codes.staged)}>
          {codes.staged}
        </span>
      ) : null}
      {codes.unstaged ? (
        <span className="weave-git-code" title={'工作区 · ' + gitCodeLabel(codes.unstaged)}>
          {codes.unstaged}
        </span>
      ) : null}
    </span>
  );
}

function ChangePath({ change }: { change: GitChange }) {
  if (!change.originalPath) return <span className="weave-git-path">{change.path}</span>;
  return (
    <span className="weave-git-path">
      <span className="weave-git-old">{change.originalPath}</span>
      <span className="weave-git-arrow" aria-hidden="true">
        →
      </span>
      <span className="weave-git-new">{change.path}</span>
    </span>
  );
}

/**
 * 只读 Git 变更清单。首次打开、切回前台、手动刷新、运行结束（refreshKey）时更新；
 * 页签可见期间周期刷新；并发请求合并，切换工程后丢弃错位响应。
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
    <section className="weave-git-changes" aria-label="Git 变更">
      <style>{styles}</style>
      <div className="weave-git-head">
        <h3 className="weave-git-title">
          Git 变更
          {data && data.status !== 'missing' ? (
            <span className="weave-git-count" aria-label={count + ' 项变更'}>
              {count}
            </span>
          ) : null}
          {showStale && stale ? <span className="weave-git-stale">未刷新</span> : null}
        </h3>
        <div className="weave-git-actions">
          <button
            type="button"
            className="weave-git-refresh"
            onClick={() => load()}
            disabled={refreshing}
            aria-busy={refreshing}
            aria-label="刷新 Git 变更"
          >
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
      </div>

      {error ? (
        <div className={'weave-git-banner' + (data ? ' is-info' : '')} role="alert">
          <span>
            {data ? '刷新失败：' + errorText : errorText}
            {data ? ' 当前显示上次结果。' : ''}
          </span>
          <button type="button" className="weave-git-retry" onClick={() => load()}>
            重试
          </button>
        </div>
      ) : null}

      <div className="weave-git-body">
        {loading && !data ? (
          <p className="weave-git-empty" role="status">
            正在读取 Git 变更…
          </p>
        ) : null}

        {!loading && data?.status === 'missing' ? (
          <p className="weave-git-empty" role="status">
            {emptyText}
            <small>在工程目录初始化 Git 仓库后，这里会列出尚未提交的变更。</small>
          </p>
        ) : null}

        {data && data.status !== 'missing' && count === 0 ? (
          <p className="weave-git-empty" role="status">
            {emptyText}
            {data.status === 'unborn' ? <small>仓库暂无首次提交。</small> : null}
          </p>
        ) : null}

        {data && data.status !== 'missing' && count > 0 ? (
          <>
            {data.status === 'unborn' ? (
              <p className="weave-git-foot">仓库暂无首次提交，以下为已暂存和未跟踪文件。</p>
            ) : null}
            <ul className="weave-git-list" aria-label="工程目录内的 Git 变更">
              {changes.map((change) => (
                <li
                  key={change.path}
                  className="weave-git-row"
                  data-status={change.status}
                >
                  <span className="weave-git-marker" aria-hidden="true">
                    {gitMarker(change)}
                  </span>
                  <ChangeCodes change={change} />
                  <ChangePath change={change} />
                  <span className="weave-git-status">{gitStatusLabel(change.status)}</span>
                </li>
              ))}
            </ul>
            {data.truncated ? (
              <p className="weave-git-foot">变更过多，仅显示前 {count} 项。</p>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}
