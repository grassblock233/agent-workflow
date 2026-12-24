import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { api, type DirectoryListing } from '../api/index';
import Icon from '../primitives/Icon';
import { breadcrumbs, errorCode, filterDirectories, type DirectoryRow } from './logic';
import { useModalDialog } from './useModalDialog';

export type DialogAction = { label: string; run: (signal?: AbortSignal) => Promise<void> };
export type SelectFailure = Error & { action?: DialogAction };

type Problem = { message: string; path: string; action?: DialogAction };

type Props = {
  trigger: RefObject<HTMLElement | null>;
  title: string;
  initialPath?: string;
  description?: string;
  confirmLabel?: string;
  readingLabel?: string;
  confirmingLabel?: string;
  explainError?: (error: unknown) => string;
  onClose: () => void;
  onSelect: (path: string, signal?: AbortSignal) => void | Promise<void>;
};

function readError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const code = errorCode(error);
  if (code === 'ENOENT' || /ENOENT/.test(message)) return '目录不存在或已被移动，请返回上一级重试。';
  if (code === 'EACCES' || code === 'EPERM' || /EACCES|EPERM/.test(message))
    return '没有读取该目录的权限，请选择其他目录。';
  if (/failed to fetch|networkerror|load failed|fetch failed/i.test(message))
    return '无法连接本机服务，请确认服务正在运行后重试。';
  return message || '无法读取目录，请重试。';
}

export default function DirectoryDialog({
  trigger,
  title,
  initialPath = '',
  description,
  confirmLabel = '选择当前目录',
  readingLabel = '正在读取目录…',
  confirmingLabel = '正在处理…',
  explainError,
  onClose,
  onSelect,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const pending = useRef<AbortController | null>(null);
  const listedPath = useRef<string | undefined>(undefined);
  const [listing, setListing] = useState<DirectoryListing>();
  const [filter, setFilter] = useState('');
  const [hidden, setHidden] = useState(false);
  const directories = filterDirectories((listing?.directories ?? []) as DirectoryRow[], filter, hidden);
  const [operation, setOperation] = useState<'read' | 'confirm' | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const explain = useRef(explainError);
  explain.current = explainError;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: heading,
    onClose,
    beforeDismiss: () => pending.current?.abort(),
  });

  const run = useCallback(
    async (kind: 'read' | 'confirm', path: string, action: (signal: AbortSignal) => Promise<void>) => {
      if (pending.current) return;
      const request = new AbortController();
      pending.current = request;
      setOperation(kind);
      setProblem(undefined);
      try {
        await action(request.signal);
      } catch (error) {
        if (!request.signal.aborted) {
          const failure = error as SelectFailure;
          const message =
            kind === 'read'
              ? readError(error)
              : failure?.action
                ? failure.message
                : (explain.current?.(error) ??
                  (error instanceof Error ? error.message : '操作失败，请重试。'));
          setProblem({ message, path, action: failure?.action });
        }
      } finally {
        if (pending.current === request) {
          pending.current = null;
          setOperation(null);
        }
      }
    },
    [],
  );

  const browse = useCallback(
    (path: string) =>
      void run('read', path, async (signal) => {
        const result = await api.workspaceDirectories(path, signal);
        if (!signal.aborted) {
          // Keep a filter typed while the first listing is still loading, but clear it on navigation.
          if (listedPath.current && listedPath.current !== result.path) setFilter('');
          listedPath.current = result.path;
          setListing(result);
        }
      }),
    [run],
  );

  useEffect(() => {
    void browse(initialPath);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [browse, initialPath]);

  useLayoutEffect(() => {
    if (listing && document.activeElement !== search.current) heading.current?.focus();
  }, [listing]);
  useLayoutEffect(() => {
    if (problem) alert.current?.focus();
  }, [problem]);

  function confirm() {
    if (!listing) return;
    void run('confirm', listing.path, async (signal) => {
      await onSelect(listing.path, signal);
      close();
    });
  }

  function runAction(path: string, action: DialogAction) {
    void run('confirm', path, async (signal) => {
      await action.run(signal);
      close();
    });
  }

  function navigateRows(event: KeyboardEvent<HTMLUListElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const index = rows.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? rows.length - 1
          : index + (event.key === 'ArrowDown' ? 1 : -1);
    rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
  }

  const trail = breadcrumbs(listing?.path ?? '');
  const busy = !!operation;
  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-dir-dialog"
      aria-labelledby="proj-dir-title"
      aria-describedby={description ? 'proj-dir-description' : undefined}
      onCancel={onCancel}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="proj-dir-title">{title}</h2>
          {description && <p id="proj-dir-description">{description}</p>}
        </header>
        <div className="proj-dir-location">
          <div className="proj-dir-up">
            <button
              type="button"
              className="proj-btn"
              disabled={listing?.parentPath == null}
              aria-disabled={busy || undefined}
              onClick={() => {
                if (listing?.parentPath != null) browse(listing.parentPath);
              }}
            >
              <Icon name="arrow-up" size={14} />
              上一级
            </button>
            <h3 ref={heading} tabIndex={-1} className="proj-dir-current">
              <Icon name="folder2" size={15} />
              <span>当前目录</span>
              {listing?.path && <code>{listing.path}</code>}
            </h3>
          </div>
          {trail.length > 0 && (
            <nav className="proj-crumbs" aria-label="目录路径">
              {trail.map((crumb, index) =>
                index === trail.length - 1 ? (
                  <span key={crumb.path} className="proj-crumb is-current" aria-current="page">
                    {crumb.label}
                  </span>
                ) : (
                  <span key={crumb.path} className="proj-crumb">
                    <button
                      type="button"
                      aria-disabled={busy || undefined}
                      onClick={() => {
                        if (!busy) browse(crumb.path);
                      }}
                    >
                      {crumb.label}
                    </button>
                    <Icon name="chevron-right" size={11} />
                  </span>
                ),
              )}
            </nav>
          )}
        </div>
        <div className="proj-dir-tools">
          <label className="proj-search">
            <Icon name="search" size={14} />
            <input
              type="search"
              ref={search}
              aria-label="搜索当前目录"
              placeholder="搜索当前目录"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </label>
          <label className="proj-check">
            <input type="checkbox" checked={hidden} onChange={(event) => setHidden(event.target.checked)} />{' '}
            显示隐藏目录
          </label>
        </div>
        <div className="proj-dir-content" key={listing?.path}>
          <p className="proj-dir-status" role="status">
            {operation === 'read' ? readingLabel : operation === 'confirm' ? confirmingLabel : ''}
          </p>
          {problem && (
            <div className="proj-dir-error proj-alert" role="alert">
              <p ref={alert} tabIndex={-1}>
                {problem.message}
              </p>
              <div className="proj-dir-error-actions">
                {problem.action && (
                  <button
                    type="button"
                    className="proj-btn primary"
                    aria-disabled={busy || undefined}
                    onClick={() => {
                      if (!busy && problem.action) runAction(problem.path, problem.action);
                    }}
                  >
                    {problem.action.label}
                  </button>
                )}
                <button
                  type="button"
                  className="proj-btn"
                  aria-disabled={busy || undefined}
                  onClick={() => {
                    if (busy) return;
                    heading.current?.focus();
                    browse(problem.path);
                  }}
                >
                  重新读取
                </button>
                {!listing && problem.path && (
                  <button type="button" className="proj-btn" disabled={busy} onClick={() => browse('')}>
                    浏览主目录
                  </button>
                )}
              </div>
            </div>
          )}
          {listing &&
            (directories.length ? (
              <ul aria-label="子目录" className="proj-dir-list" onKeyDown={navigateRows}>
                {directories.map(({ name, path }) => (
                  <li key={path}>
                    <button
                      type="button"
                      aria-disabled={busy || undefined}
                      onClick={() => {
                        if (!busy) browse(path);
                      }}
                    >
                      <Icon name="folder-fill" size={17} />
                      <span>{name}</span>
                      <Icon name="chevron-right" size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="proj-dir-empty">
                {listing.directories.length
                  ? '没有匹配的文件夹，请调整搜索或显示隐藏目录。'
                  : '没有子目录，仍可选择当前目录。'}
              </p>
            ))}
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" className="proj-btn" onClick={requestClose}>
            取消
          </button>
          <button type="button" className="proj-btn primary" disabled={!listing || busy} onClick={confirm}>
            {confirmLabel}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
