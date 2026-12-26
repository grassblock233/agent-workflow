import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import {
  ArrowUpIcon,
  ChevronRightIcon,
  FolderIcon,
  SearchIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { api, type DirectoryListing } from '../api/index';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import {
  Item,
  ItemContent,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { breadcrumbs, errorCode, filterDirectories, type DirectoryRow } from './logic';

export type DialogAction = { label: string; run: (signal?: AbortSignal) => Promise<void> };
export type SelectFailure = Error & { action?: DialogAction };

type Problem = { message: string; path: string; action?: DialogAction };

type Props = {
  /** 兼容旧调用方传入的焦点触发按钮；Base UI 自动把焦点还给打开前的元素。 */
  trigger?: RefObject<HTMLElement | null>;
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
  const heading = useRef<HTMLHeadingElement>(null);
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
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => {
      pending.current?.abort();
    },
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
    if (listing) heading.current?.focus();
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
  const statusText =
    operation === 'read' ? readingLabel : operation === 'confirm' ? confirmingLabel : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent className="flex max-h-[min(84dvh,720px)] w-[min(600px,calc(100%-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[600px]">
        <DialogHeader className="flex-none gap-1.5 px-5 pt-4 pb-2.5 pr-12">
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <div className="flex flex-none flex-col gap-2 border-y bg-muted/40 px-5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={listing?.parentPath == null || busy}
              onClick={() => {
                if (listing?.parentPath != null) browse(listing.parentPath);
              }}
            >
              <ArrowUpIcon data-icon="inline-start" />
              上一级
            </Button>
            <h3
              ref={heading}
              tabIndex={-1}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-semibold text-secondary-foreground outline-none"
            >
              <FolderIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <span className="shrink-0">当前目录</span>
              {listing?.path && (
                <code
                  className="truncate font-mono text-xs font-normal text-muted-foreground"
                  title={listing.path}
                >
                  {listing.path}
                </code>
              )}
            </h3>
          </div>
          {trail.length > 0 && (
            <Breadcrumb aria-label="目录路径">
              <BreadcrumbList className="gap-1 text-xs">
                {trail.map((crumb, index) =>
                  index === trail.length - 1 ? (
                    <BreadcrumbItem key={crumb.path}>
                      <BreadcrumbPage>{crumb.label}</BreadcrumbPage>
                    </BreadcrumbItem>
                  ) : (
                    <BreadcrumbItem key={crumb.path}>
                      <BreadcrumbLink
                        render={
                          <button
                            type="button"
                            className="cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                            disabled={busy}
                            onClick={() => {
                              if (!busy) browse(crumb.path);
                            }}
                          />
                        }
                      >
                        {crumb.label}
                      </BreadcrumbLink>
                      <BreadcrumbSeparator />
                    </BreadcrumbItem>
                  ),
                )}
              </BreadcrumbList>
            </Breadcrumb>
          )}
        </div>
        <div className="flex flex-none flex-wrap items-center gap-2 px-5 pt-3">
          <InputGroup className="min-w-44 flex-1">
            <InputGroupAddon align="inline-start">
              <SearchIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              aria-label="搜索当前目录"
              placeholder="搜索当前目录"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </InputGroup>
          <Field orientation="horizontal" className="w-auto">
            <Checkbox
              id="proj-dir-hidden"
              checked={hidden}
              onCheckedChange={(checked) => setHidden(checked)}
            />
            <FieldLabel htmlFor="proj-dir-hidden" className="font-normal">
              显示隐藏目录
            </FieldLabel>
          </Field>
        </div>
        <div
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-5 pt-2.5 pb-3"
          key={listing?.path}
        >
          <p
            className="flex min-h-4 items-center gap-1.5 text-xs text-muted-foreground"
            role="status"
          >
            {busy && <Spinner aria-hidden="true" className="size-3.5" />}
            {statusText}
          </p>
          {problem && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>
                <p ref={alert} tabIndex={-1} className="outline-none">
                  {problem.message}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {problem.action && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        if (!busy && problem.action) runAction(problem.path, problem.action);
                      }}
                    >
                      {problem.action.label}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      if (busy) return;
                      heading.current?.focus();
                      browse(problem.path);
                    }}
                  >
                    重新读取
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          )}
          {listing &&
            (directories.length ? (
              <ul
                aria-label="子目录"
                className="flex flex-col gap-0.5"
                onKeyDown={navigateRows}
              >
                {directories.map(({ name, path }) => (
                  <li key={path}>
                    <Item
                      render={
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (!busy) browse(path);
                          }}
                        />
                      }
                      variant="interactive"
                      size="sm"
                      className="w-full flex-nowrap gap-2 px-2 py-1.5 text-left"
                    >
                      <ItemMedia variant="icon" className="text-primary">
                        <FolderIcon aria-hidden="true" />
                      </ItemMedia>
                      <ItemContent className="min-w-0">
                        <ItemTitle className="line-clamp-1 font-normal wrap-anywhere">
                          {name}
                        </ItemTitle>
                      </ItemContent>
                      <ChevronRightIcon
                        className="ml-auto size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </Item>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty className="border-0 p-4">
                <EmptyHeader className="max-w-none gap-1">
                  <EmptyTitle>
                    {listing.directories.length ? '没有匹配的文件夹' : '没有子目录'}
                  </EmptyTitle>
                  <EmptyDescription>
                    {listing.directories.length
                      ? '请调整搜索或显示隐藏目录。'
                      : '仍可选择当前目录。'}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ))}
        </div>
        <DialogFooter className="mx-0 mb-0 flex-none flex-row items-center justify-end gap-2 rounded-b-xl border-t bg-card px-5 py-3 sm:justify-end">
          <Button type="button" variant="outline" onClick={requestClose}>
            取消
          </Button>
          <Button type="button" disabled={!listing || busy} onClick={confirm}>
            {operation === 'confirm' ? confirmingLabel : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
