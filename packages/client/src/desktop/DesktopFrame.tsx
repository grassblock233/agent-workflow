import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import Icon from '../primitives/Icon';
import { useModalDialog } from '../projects/useModalDialog';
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

type OpenMenu = { kind: 'menu'; id: string; initial: 'first' | 'last' } | { kind: 'overflow'; initial: 'first' | 'last' };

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

function enabledMenuButtons(root: HTMLElement | null): HTMLButtonElement[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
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
  const [open, setOpen] = useState<OpenMenu>();
  const menuZone = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const menuButtons = useRef(new Map<string, HTMLButtonElement>());
  const overflowButton = useRef<HTMLButtonElement>(null);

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
    if (windowState?.theme && typeof document !== 'undefined') {
      document.documentElement.dataset.theme = windowState.theme;
      document.documentElement.dataset.accent = windowState.accent;
    }
  }, [windowState?.theme, windowState?.accent]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(max-width: 960px)');
    const sync = () => {
      setNarrow(media.matches);
      setOpen(undefined);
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

  const focusTrigger = useCallback(() => {
    const target = trigger.current;
    if (target && target.isConnected) target.focus();
  }, []);

  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      setOpen(undefined);
      if (restoreFocus) focusTrigger();
    },
    [focusTrigger],
  );

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      const buttons = enabledMenuButtons(popup.current);
      if (!buttons.length) return;
      (open.initial === 'last' ? buttons[buttons.length - 1] : buttons[0])?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const away = (event: PointerEvent) => {
      if (menuZone.current?.contains(event.target as Node)) return;
      setOpen(undefined);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);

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

  const openMenu = (next: OpenMenu, triggerElement: HTMLElement | null) => {
    trigger.current = triggerElement;
    setOpen(next);
  };

  const toggleMenuButton = (id: string, element: HTMLButtonElement) => {
    if (open?.kind === 'menu' && open.id === id) {
      closeMenu(true);
      return;
    }
    openMenu({ kind: 'menu', id, initial: 'first' }, element);
  };

  const runItem = (item: ItemButton) => {
    if (item.disabled) return;
    closeMenu(true);
    onMenuAction(item.action);
  };

  const movePopupFocus = (event: ReactKeyboardEvent<HTMLDivElement>, delta: number) => {
    const buttons = enabledMenuButtons(popup.current);
    if (!buttons.length) return;
    event.preventDefault();
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      current < 0
        ? delta > 0
          ? 0
          : buttons.length - 1
        : ((current + delta) % buttons.length + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  const onPopupKeys = (event: ReactKeyboardEvent<HTMLDivElement>, menuIndex: number) => {
    const key = event.key;
    if (key === 'ArrowDown') {
      movePopupFocus(event, 1);
      return;
    }
    if (key === 'ArrowUp') {
      movePopupFocus(event, -1);
      return;
    }
    if (key === 'Home' || key === 'End') {
      const buttons = enabledMenuButtons(popup.current);
      if (!buttons.length) return;
      event.preventDefault();
      buttons[key === 'Home' ? 0 : buttons.length - 1]?.focus();
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (key === 'Tab') {
      closeMenu(false);
      return;
    }
    if ((key === 'ArrowLeft' || key === 'ArrowRight') && menuIndex >= 0 && !narrow) {
      event.preventDefault();
      const nextIndex = stepMenu(menuIndex, key === 'ArrowRight' ? 1 : -1, menus.length);
      const next = menus[nextIndex];
      if (!next) return;
      const button = menuButtons.current.get(next.id) ?? null;
      openMenu({ kind: 'menu', id: next.id, initial: 'first' }, button);
    }
  };

  const onMenuButtonKeys = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    id: string,
    index: number,
  ) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu(
        { kind: 'menu', id, initial: event.key === 'ArrowDown' ? 'first' : 'last' },
        event.currentTarget,
      );
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const next = menus[stepMenu(index, event.key === 'ArrowRight' ? 1 : -1, menus.length)];
      if (!next) return;
      if (open) {
        openMenu(
          { kind: 'menu', id: next.id, initial: 'first' },
          menuButtons.current.get(next.id) ?? null,
        );
      } else {
        menuButtons.current.get(next.id)?.focus();
      }
    }
  };

  const renderItems = (items: DesktopMenuItem[], menuIndex: number) => (
    <div
      ref={popup}
      className="desktop-titlebar__menu"
      role="menu"
      aria-label={menus[menuIndex]?.label}
      onKeyDown={(event) => onPopupKeys(event, menuIndex)}
      onMouseDown={(event) => event.preventDefault()}
    >
      {items.map((item, index) =>
        item.kind === 'separator' ? (
          <div key={'sep-' + index} className="desktop-titlebar__menu-sep" role="separator" />
        ) : (
          <button
            key={item.action}
            type="button"
            role="menuitem"
            className={'desktop-titlebar__menu-item' + (item.danger ? ' is-danger' : '')}
            disabled={item.disabled === true}
            aria-disabled={item.disabled === true || undefined}
            onClick={() => runItem(item)}
          >
            <span className="desktop-titlebar__menu-label">{item.label}</span>
            {item.shortcut && <kbd aria-hidden="true">{item.shortcut}</kbd>}
          </button>
        ),
      )}
    </div>
  );

  const renderOverflow = () => {
    const list: (
      | { kind: 'group'; label: string }
      | { kind: 'separator' }
      | { kind: 'item'; item: ItemButton }
    )[] = [];
    for (const menu of menus) {
      list.push({ kind: 'group', label: menu.label });
      for (const item of menu.items) {
        if (item.kind === 'separator') list.push({ kind: 'separator' });
        else list.push({ kind: 'item', item });
      }
    }
    return (
      <div
        ref={popup}
        className="desktop-titlebar__menu desktop-titlebar__menu--overflow"
        role="menu"
        aria-label="应用菜单"
        onKeyDown={(event) => onPopupKeys(event, -1)}
        onMouseDown={(event) => event.preventDefault()}
      >
        {list.map((entry, index) => {
          if (entry.kind === 'group')
            return (
              <div key={'group-' + index} className="desktop-titlebar__menu-group" role="presentation">
                {entry.label}
              </div>
            );
          if (entry.kind === 'separator')
            return <div key={'sep-' + index} className="desktop-titlebar__menu-sep" role="separator" />;
          return (
            <button
              key={entry.item.action}
              type="button"
              role="menuitem"
              className="desktop-titlebar__menu-item"
              disabled={entry.item.disabled === true}
              aria-disabled={entry.item.disabled === true || undefined}
              onClick={() => runItem(entry.item)}
            >
              <span className="desktop-titlebar__menu-label">{entry.item.label}</span>
              {entry.item.shortcut && <kbd aria-hidden="true">{entry.item.shortcut}</kbd>}
            </button>
          );
        })}
      </div>
    );
  };

  const title =
    role === 'project' ? (projectName ? `${projectName} · 织序` : '织序') : '织序 Weave';

  return (
    <div className="desktop-frame">
      <header className="desktop-titlebar" onDoubleClick={toggleBlankMaximize}>
        <span className="desktop-titlebar__mark" aria-hidden="true">
          <Icon name="diagram-3-fill" size={14} />
        </span>
        <div className="desktop-titlebar__menus" ref={menuZone} role="menubar" aria-label="应用菜单">
          {narrow ? (
            <button
              ref={overflowButton}
              type="button"
              className="desktop-titlebar__menu-button"
              aria-haspopup="menu"
              aria-expanded={open?.kind === 'overflow'}
              aria-label="菜单"
              onClick={() => {
                if (open?.kind === 'overflow') closeMenu(true);
                else openMenu({ kind: 'overflow', initial: 'first' }, overflowButton.current);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  openMenu(
                    { kind: 'overflow', initial: event.key === 'ArrowDown' ? 'first' : 'last' },
                    overflowButton.current,
                  );
                } else if (event.key === 'Escape') {
                  closeMenu(true);
                }
              }}
            >
              <Icon name="list" size={14} />
              <span>菜单</span>
            </button>
          ) : (
            menus.map((menu, index) => (
              <div className="desktop-titlebar__menu-wrap" key={menu.id}>
                <button
                  type="button"
                  ref={(element) => {
                    if (element) menuButtons.current.set(menu.id, element);
                    else menuButtons.current.delete(menu.id);
                  }}
                  className={
                    'desktop-titlebar__menu-button' +
                    (open?.kind === 'menu' && open.id === menu.id ? ' is-open' : '')
                  }
                  aria-haspopup="menu"
                  aria-expanded={open?.kind === 'menu' && open.id === menu.id}
                  onClick={(event) => toggleMenuButton(menu.id, event.currentTarget)}
                  onKeyDown={(event) => onMenuButtonKeys(event, menu.id, index)}
                  onMouseEnter={() => {
                    if (open && open.kind === 'menu' && open.id !== menu.id) {
                      openMenu(
                        { kind: 'menu', id: menu.id, initial: 'first' },
                        menuButtons.current.get(menu.id) ?? null,
                      );
                    }
                  }}
                >
                  {menu.label}
                </button>
                {open?.kind === 'menu' && open.id === menu.id && renderItems(menu.items, index)}
              </div>
            ))
          )}
          {narrow && open?.kind === 'overflow' && renderOverflow()}
        </div>
        <div className="desktop-titlebar__drag">
          <span className="desktop-titlebar__project" title={role === 'project' ? projectName : undefined}>
            {title}
          </span>
        </div>
        <div className="desktop-titlebar__controls">
          <button
            type="button"
            className="desktop-titlebar__control"
            aria-label="最小化"
            title="最小化"
            onClick={() => focusControl('minimize')}
          >
            <Icon name="dash-lg" size={12} />
          </button>
          <button
            type="button"
            className="desktop-titlebar__control"
            aria-label={windowState?.maximized ? '还原' : '最大化'}
            title={windowState?.maximized ? '还原' : '最大化'}
            onClick={() => focusControl('toggleMaximize')}
          >
            <Icon name={windowState?.maximized ? 'fullscreen-exit' : 'square'} size={10} />
          </button>
          <button
            type="button"
            className="desktop-titlebar__control desktop-titlebar__control--close"
            aria-label="关闭"
            title="关闭"
            onClick={() => focusControl('requestClose')}
          >
            <Icon name="x-lg" size={12} />
          </button>
        </div>
      </header>
      {notice && (
        <div className="desktop-notice" role="status">
          {notice}
        </div>
      )}
      <div className="desktop-frame__content">{children}</div>
      {downloads.length > 0 && (
        <div className="desktop-downloads" aria-live="polite">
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
  return (
    <div
      className={'desktop-download is-' + download.state}
      role="status"
      title={download.state === 'completed' ? download.savePath : undefined}
    >
      <span className="desktop-download__text">{text}</span>
      {download.state === 'progress' && percent !== undefined && (
        <span className="desktop-download__bar" aria-hidden="true">
          <span style={{ width: percent + '%' }} />
        </span>
      )}
    </div>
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
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [info, setInfo] = useState<DesktopAppInfo>();
  const [problem, setProblem] = useState('');
  const [copied, setCopied] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose } = useModalDialog({
    dialog,
    initialFocus: closeButton,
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
        setCopied(`已复制诊断编号 ${result.value.diagnosticId}`);
        onNotice(`已复制诊断编号 ${result.value.diagnosticId}`);
      } else {
        setCopied('复制失败，请稍后重试。');
      }
    } catch {
      setCopied('复制失败，请稍后重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog desktop-about"
      aria-labelledby="desktop-about-title"
      onCancel={onCancel}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="desktop-about-title">关于织序</h2>
          <p>桌面版的版本、运行架构与本机诊断入口；不显示凭据或原始日志。</p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          {info && (
            <dl className="desktop-about__list">
              <div>
                <dt>应用</dt>
                <dd>{info.name}</dd>
              </div>
              <div>
                <dt>版本</dt>
                <dd>v{info.version}</dd>
              </div>
              <div>
                <dt>平台与架构</dt>
                <dd>
                  {info.platform} · {info.arch}
                </dd>
              </div>
              <div>
                <dt>Electron</dt>
                <dd>{info.electronVersion || '未知'}</dd>
              </div>
              <div>
                <dt>诊断编号</dt>
                <dd>
                  <code>{info.diagnosticId}</code>
                </dd>
              </div>
              <div>
                <dt>日志目录</dt>
                <dd>
                  <code>{info.logDirectory}</code>
                </dd>
              </div>
            </dl>
          )}
          {!info && !problem && (
            <p className="proj-hint" role="status">
              正在读取应用信息…
            </p>
          )}
          {copied && (
            <p className="proj-notice" role="status">
              {copied}
            </p>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <button
            type="button"
            className="proj-btn"
            disabled={busy || !info}
            onClick={() => void copyDiagnostic()}
          >
            {busy ? '正在复制…' : '复制诊断编号'}
          </button>
          <button ref={closeButton} type="button" className="proj-btn primary" onClick={requestClose}>
            关闭
          </button>
        </footer>
      </div>
    </dialog>
  );
}

export default DesktopFrame;
