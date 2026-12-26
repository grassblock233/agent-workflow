import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  CircleCheckIcon,
  CopyIcon,
  ListIcon,
  MinusIcon,
  NetworkIcon,
  SquareIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react';
import {
  dialogBodyClass,
  dialogFooterClass,
  dialogHeaderClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';
import { stopShortcutPropagation } from '@/components/patterns/dialog-keyboard';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import {
  buildDesktopMenus,
  isEditableTarget,
  stepMenu,
  type DesktopMenuItem,
  type DesktopShellState,
} from './menus';
import {
  desktopBridge,
  type DesktopAppInfo,
  type DesktopDownload,
  type DesktopMenuAction,
  type DesktopWindowRole,
  type DesktopWindowState,
} from './bridge';
import { applyDesktopAppearance } from '../lib/appearance';

type Props = {
  role: DesktopWindowRole;
  projectName?: string;
  shellState?: DesktopShellState;
  onMenuAction: (action: DesktopMenuAction) => void;
  notice?: string;
  downloads?: DesktopDownload[];
  aboutOpen?: boolean;
  onAboutClose?: () => void;
  onNotice?: (text: string) => void;
  children: ReactNode;
};

type ItemButton = Extract<DesktopMenuItem, { kind: 'item' }>;

/** Base UI 在合成事件上挂的取消钩子：调用后不再执行组件自身的键盘处理。 */
type MenuKeyEvent = ReactKeyboardEvent<HTMLDivElement> & {
  preventBaseUIHandler?: () => void;
};

/** 把菜单定义按分隔线切成若干组：组内放 `DropdownMenuGroup`，分隔线留在组外。 */
function menuItemRuns(items: DesktopMenuItem[]): ItemButton[][] {
  const runs: ItemButton[][] = [];
  let current: ItemButton[] = [];
  for (const item of items) {
    if (item.kind === 'separator') {
      if (current.length > 0) {
        runs.push(current);
        current = [];
      }
      continue;
    }
    current.push(item);
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

export function DesktopFrame({
  role,
  projectName,
  shellState,
  onMenuAction,
  notice,
  downloads = [],
  aboutOpen = false,
  onAboutClose,
  onNotice,
  children,
}: Props) {
  const bridge = useMemo(() => desktopBridge(), []);
  const [windowState, setWindowState] = useState<DesktopWindowState>();
  const [editableFocused, setEditableFocused] = useState(false);
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 960px)').matches
      : false,
  );
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());

  const menus = useMemo(
    () => buildDesktopMenus({ role, shell: shellState, editableFocused }),
    [role, shellState, editableFocused],
  );

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    void bridge.windowState().then((result) => {
      if (live && result.ok) setWindowState(result.value);
    });
    const off = bridge.onWindowState((state) => setWindowState(state));
    return () => {
      live = false;
      off();
    };
  }, [bridge]);

  useEffect(() => {
    if (!windowState) return;
    applyDesktopAppearance(windowState);
  }, [windowState]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(max-width: 960px)');
    const sync = () => {
      setNarrow(media.matches);
      setOpenMenuId(null);
    };
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const focus = (event: FocusEvent) => setEditableFocused(isEditableTarget(event.target));
    const blur = () => {
      window.setTimeout(() => setEditableFocused(isEditableTarget(document.activeElement)), 0);
    };
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', blur);
    return () => {
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', blur);
    };
  }, []);

  const focusControl = (action: 'minimize' | 'toggleMaximize' | 'requestClose') => {
    if (!bridge) return;
    void bridge.windowAction(action).then((result) => {
      if (result.ok) setWindowState(result.value);
    });
  };

  const toggleBlankMaximize = (event: React.MouseEvent<HTMLElement>) => {
    const target = event.target as Element | null;
    if (target?.closest('button, a, input, textarea, select, [role="menu"], [role="menuitem"]')) return;
    if (!bridge) return;
    void bridge.windowAction('toggleMaximize').then((result) => {
      if (result.ok) setWindowState(result.value);
    });
  };

  const setTriggerRef = (id: string, element: HTMLButtonElement | null) => {
    if (element) triggerRefs.current.set(id, element);
    else triggerRefs.current.delete(id);
  };

  /** 受控打开状态：同一时刻只保留一个标题栏菜单，悬停切换与左右键切换都走这里。 */
  const onMenuOpenChange = (menuId: string, next: boolean) => {
    if (next) {
      setOpenMenuId(menuId);
      return;
    }
    setOpenMenuId((current) => (current === menuId ? null : current));
  };

  const hoverMenu = (menuId: string) => {
    if (openMenuId !== null && openMenuId !== menuId) setOpenMenuId(menuId);
  };

  /** 菜单未展开时左右键在顶层入口之间移动焦点；已展开时焦点在浮层里，由浮层处理。 */
  const onTriggerKeys = (event: ReactKeyboardEvent<HTMLDivElement>, menuIndex: number) => {
    if (narrow || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    event.preventDefault();
    const next = menus[stepMenu(menuIndex, event.key === 'ArrowRight' ? 1 : -1, menus.length)];
    if (!next) return;
    if (openMenuId !== null) {
      setOpenMenuId(next.id);
      return;
    }
    triggerRefs.current.get(next.id)?.focus();
  };

  /**
   * 菜单内的方向键、Home/End 与顶层左右切换。
   * Base UI 1.10 会把 aria-disabled 的菜单项留在方向键序列里（可聚焦但不可激活）；标题栏原有行为
   * 是跳过禁用项，因此这里只接管可导航项的焦点移动，其余（角色、Escape/Tab、外部点击、焦点归还、
   * typeahead、禁用项不可激活）仍由 Base UI 负责；移动焦点会经菜单项的 onFocus 同步回 Base UI 状态。
   */
  const onPopupKeys = (event: MenuKeyEvent, menuIndex: number) => {
    const key = event.key;
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      if (narrow || menuIndex < 0) return;
      event.preventDefault();
      event.stopPropagation();
      event.preventBaseUIHandler?.();
      const next = menus[stepMenu(menuIndex, key === 'ArrowRight' ? 1 : -1, menus.length)];
      if (next) setOpenMenuId(next.id);
      return;
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].filter((item) => item.getAttribute('aria-disabled') !== 'true');
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.preventBaseUIHandler?.();
    const active = typeof document === 'undefined' ? null : document.activeElement;
    const current = active instanceof HTMLElement ? items.indexOf(active) : -1;
    let nextIndex: number;
    if (key === 'Home') nextIndex = 0;
    else if (key === 'End') nextIndex = items.length - 1;
    else if (key === 'ArrowDown') nextIndex = current < 0 ? 0 : (current + 1) % items.length;
    else nextIndex = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const runItem = (item: ItemButton) => {
    if (item.disabled) return;
    setOpenMenuId(null);
    onMenuAction(item.action);
  };

  const renderItem = (item: ItemButton) => (
    <DropdownMenuItem
      key={item.action}
      label={item.label}
      variant={item.danger ? 'destructive' : 'default'}
      disabled={item.disabled === true}
      onClick={() => runItem(item)}
    >
      <span className="desktop-titlebar__menu-label">{item.label}</span>
      {item.shortcut && (
        <DropdownMenuShortcut aria-hidden="true">{item.shortcut}</DropdownMenuShortcut>
      )}
    </DropdownMenuItem>
  );

  const renderRuns = (items: DesktopMenuItem[], label?: string) =>
    menuItemRuns(items).map((run, runIndex) => (
      <Fragment key={label ? `${label}-${runIndex}` : runIndex}>
        {runIndex > 0 && <DropdownMenuSeparator />}
        <DropdownMenuGroup>
          {runIndex === 0 && label !== undefined && <DropdownMenuLabel>{label}</DropdownMenuLabel>}
          {run.map(renderItem)}
        </DropdownMenuGroup>
      </Fragment>
    ));

  const title =
    role === 'project' ? (projectName ? `${projectName} · 织序` : '织序') : '织序 Weave';

  return (
    <div className="desktop-frame relative flex h-dvh min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <header
        className="desktop-titlebar flex h-9 flex-none items-center gap-0.5 border-b border-border bg-background pl-2 select-none"
        onDoubleClick={toggleBlankMaximize}
      >
        <span
          className="desktop-titlebar__mark mr-1 flex size-[22px] flex-none items-center justify-center rounded-md bg-brand-soft text-brand inset-ring-1 inset-ring-brand-line"
          aria-hidden="true"
        >
          <NetworkIcon className="size-3.5" aria-hidden="true" />
        </span>
        <div
          className="desktop-titlebar__menus relative flex h-full flex-none items-center gap-px"
          role="menubar"
          aria-label="应用菜单"
        >
          {narrow ? (
            <DropdownMenu
              open={openMenuId === 'overflow'}
              onOpenChange={(next) => onMenuOpenChange('overflow', next)}
            >
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="desktop-titlebar__menu-button"
                  />
                }
              >
                <ListIcon data-icon="inline-start" aria-hidden="true" />
                <span>菜单</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                side="bottom"
                align="start"
                sideOffset={2}
                aria-label="应用菜单"
                className="desktop-titlebar__menu desktop-titlebar__menu--overflow w-auto min-w-60 max-w-[min(360px,calc(100vw-24px))]"
                onKeyDown={(event) => onPopupKeys(event, -1)}
              >
                {menus.map((menu, index) => (
                  <Fragment key={menu.id}>
                    {index > 0 && <DropdownMenuSeparator />}
                    {renderRuns(menu.items, menu.label)}
                  </Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            menus.map((menu, index) => (
              <div
                key={menu.id}
                className="desktop-titlebar__menu-wrap relative flex h-full items-center"
                onMouseEnter={() => hoverMenu(menu.id)}
                onKeyDown={(event) => onTriggerKeys(event, index)}
              >
                <DropdownMenu
                  open={openMenuId === menu.id}
                  onOpenChange={(next) => onMenuOpenChange(menu.id, next)}
                >
                  <DropdownMenuTrigger
                    render={
                      <Button
                        ref={(element) => setTriggerRef(menu.id, element)}
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="desktop-titlebar__menu-button"
                      />
                    }
                  >
                    {menu.label}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    side="bottom"
                    align="start"
                    sideOffset={2}
                    aria-label={menu.label}
                    className="desktop-titlebar__menu w-auto min-w-56 max-w-[min(360px,calc(100vw-24px))]"
                    finalFocus={
                      openMenuId !== null && openMenuId !== menu.id ? false : undefined
                    }
                    onKeyDown={(event) => onPopupKeys(event, index)}
                  >
                    {renderRuns(menu.items)}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ))
          )}
        </div>
        <div className="desktop-titlebar__drag flex h-full min-w-8 flex-1 items-center justify-center overflow-hidden px-3">
          <span
            className="desktop-titlebar__project max-w-[44vw] truncate text-xs font-semibold text-secondary-foreground max-[960px]:max-w-[32vw]"
            title={role === 'project' ? projectName : undefined}
          >
            {title}
          </span>
        </div>
        <div className="desktop-titlebar__controls flex h-full flex-none items-stretch">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="desktop-titlebar__control h-full w-11 rounded-none text-secondary-foreground"
            aria-label="最小化"
            title="最小化"
            onClick={() => focusControl('minimize')}
          >
            <MinusIcon aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="desktop-titlebar__control h-full w-11 rounded-none text-secondary-foreground"
            aria-label={windowState?.maximized ? '还原' : '最大化'}
            title={windowState?.maximized ? '还原' : '最大化'}
            onClick={() => focusControl('toggleMaximize')}
          >
            {windowState?.maximized ? (
              <CopyIcon aria-hidden="true" />
            ) : (
              <SquareIcon aria-hidden="true" />
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="desktop-titlebar__control desktop-titlebar__control--close h-full w-11 rounded-none text-secondary-foreground hover:bg-destructive hover:text-destructive-foreground"
            aria-label="关闭"
            title="关闭"
            onClick={() => focusControl('requestClose')}
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      </header>
      {notice && (
        <Alert
          role="status"
          className="desktop-notice pointer-events-none absolute top-11 left-1/2 w-auto max-w-[min(520px,calc(100vw-32px))] -translate-x-1/2 gap-0 border-brand-line bg-card px-3 py-1.5 text-xs text-secondary-foreground shadow-lg"
        >
          <span className="desktop-notice__text">{notice}</span>
        </Alert>
      )}
      <div className="desktop-frame__content flex min-h-0 flex-1 flex-col overflow-hidden [&>.studio-shell]:h-full [&>.studio-shell]:min-h-0 [&>.studio-shell]:flex-1 [&_.studio-main]:h-full [&_.studio-sidebar]:h-full">
        {children}
      </div>
      {downloads.length > 0 && (
        <div
          className="desktop-downloads absolute right-4 bottom-4 flex w-[min(340px,calc(100vw-32px))] flex-col gap-2 pointer-events-none max-[960px]:right-2.5 max-[960px]:bottom-2.5"
          aria-live="polite"
        >
          {downloads.map((download) => (
            <DownloadToast key={download.id} download={download} />
          ))}
        </div>
      )}
      {aboutOpen && (
        <AboutDialog
          bridge={bridge}
          onClose={() => onAboutClose?.()}
          onNotice={(text) => onNotice?.(text)}
        />
      )}
    </div>
  );
}

function DownloadToast({ download }: { download: DesktopDownload }) {
  const percent =
    download.totalBytes > 0 && download.state !== 'completed'
      ? Math.min(100, Math.round((download.receivedBytes / download.totalBytes) * 100))
      : undefined;
  let text: string;
  if (download.state === 'completed') text = `已保存：${download.filename}`;
  else if (download.state === 'cancelled') text = `已取消下载：${download.filename}`;
  else if (download.state === 'failed') text = `下载失败：${download.filename}`;
  else text = `正在下载：${download.filename}${percent !== undefined ? `（${percent}%）` : ''}`;
  const interrupted = download.state === 'cancelled' || download.state === 'failed';
  return (
    <Alert
      role="status"
      variant={interrupted ? 'warning' : 'default'}
      title={download.state === 'completed' ? download.savePath : undefined}
      className="desktop-download pointer-events-auto flex w-full flex-col gap-1.5 rounded-lg px-3 py-2 text-xs shadow-lg"
    >
      <span className="desktop-download__text wrap-anywhere">{text}</span>
      {download.state === 'progress' && percent !== undefined && (
        <span
          className="desktop-download__bar block h-[3px] overflow-hidden rounded-full bg-border"
          aria-hidden="true"
        >
          <span
            className="block h-full rounded-full bg-primary transition-[width] duration-150 ease-linear motion-reduce:transition-none"
            style={{ width: percent + '%' }}
          />
        </span>
      )}
    </Alert>
  );
}

function AboutDialog({
  bridge,
  onClose,
  onNotice,
}: {
  bridge: ReturnType<typeof desktopBridge>;
  onClose: () => void;
  onNotice: (text: string) => void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const [info, setInfo] = useState<DesktopAppInfo>();
  const [problem, setProblem] = useState('');
  const [copied, setCopied] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { open, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  useEffect(() => {
    let live = true;
    if (!bridge) {
      setProblem('桌面桥接不可用，无法读取应用信息。');
      return;
    }
    void bridge
      .appInfo()
      .then((result) => {
        if (!live) return;
        if (result.ok) setInfo(result.value);
        else setProblem('无法读取应用信息，请稍后重试。');
      })
      .catch(() => {
        if (live) setProblem('无法读取应用信息，请稍后重试。');
      });
    return () => {
      live = false;
    };
  }, [bridge]);

  async function copyDiagnostic() {
    if (!bridge || busyRef.current) return;
    setBusy(true);
    try {
      const result = await bridge.copyDiagnosticId();
      if (result.ok) {
        const text = `已复制诊断编号 ${result.value.diagnosticId}`;
        setCopied({ ok: true, text });
        onNotice(text);
      } else {
        setCopied({ ok: false, text: '复制失败，请稍后重试。' });
      }
    } catch {
      setCopied({ ok: false, text: '复制失败，请稍后重试。' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        showCloseButton={false}
        initialFocus={closeButton}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <DialogHeader className={dialogHeaderClass}>
          <DialogTitle>关于织序</DialogTitle>
          <DialogDescription>
            桌面版的版本、运行架构与本机诊断入口；不显示凭据或原始日志。
          </DialogDescription>
        </DialogHeader>
        <div className={dialogBodyClass}>
          {problem && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          )}
          {info && (
            <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2">
              <dt className="text-xs text-muted-foreground">应用</dt>
              <dd className="m-0 min-w-0 text-sm wrap-anywhere">{info.name}</dd>
              <dt className="text-xs text-muted-foreground">版本</dt>
              <dd className="m-0 min-w-0 text-sm wrap-anywhere">v{info.version}</dd>
              <dt className="text-xs text-muted-foreground">平台与架构</dt>
              <dd className="m-0 min-w-0 text-sm wrap-anywhere">
                {info.platform} · {info.arch}
              </dd>
              <dt className="text-xs text-muted-foreground">Electron</dt>
              <dd className="m-0 min-w-0 text-sm wrap-anywhere">
                {info.electronVersion || '未知'}
              </dd>
              <dt className="text-xs text-muted-foreground">诊断编号</dt>
              <dd className="m-0 min-w-0 text-sm wrap-anywhere">
                <code className="font-mono text-xs">{info.diagnosticId}</code>
              </dd>
              <dt className="text-xs text-muted-foreground">日志目录</dt>
              <dd className="m-0 min-w-0 text-sm wrap-anywhere">
                <code className="font-mono text-xs">{info.logDirectory}</code>
              </dd>
            </dl>
          )}
          {!info && !problem && (
            <p
              className="flex items-center gap-2 text-xs text-muted-foreground"
              role="status"
            >
              <Spinner aria-hidden="true" className="size-3.5" />
              正在读取应用信息…
            </p>
          )}
          {copied && (
            <Alert
              variant={copied.ok ? 'success' : 'destructive'}
              role={copied.ok ? 'status' : undefined}
            >
              {copied.ok ? (
                <CircleCheckIcon aria-hidden="true" />
              ) : (
                <TriangleAlertIcon aria-hidden="true" />
              )}
              <AlertDescription>{copied.text}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter className={dialogFooterClass}>
          <Button
            type="button"
            variant="outline"
            disabled={busy || !info}
            onClick={() => void copyDiagnostic()}
          >
            {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {busy ? '正在复制…' : '复制诊断编号'}
          </Button>
          <Button ref={closeButton} type="button" onClick={requestClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default DesktopFrame;
