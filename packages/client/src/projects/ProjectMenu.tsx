import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { ProjectInfo } from '@weave/contracts';
import { desktopBridge, type DesktopWindowState } from '../desktop/bridge';
import Icon from '../primitives/Icon';
import { useModalDialog } from './useModalDialog';

const repository = 'https://github.com/grassblock233/agent-workflow';
const options = [
  ['light', '浅色', 'sun'],
  ['dark', '深色', 'moon-stars'],
  ['system', '跟随系统', 'display'],
] as const;

type Theme = DesktopWindowState['themeSource'];
export const appearanceKey = 'weave.appearance';

function readWebAppearance(): Theme {
  let value;
  try {
    value = localStorage.getItem(appearanceKey);
  } catch {
    // 禁用本地存储时仍可跟随系统。
  }
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function restoreWebAppearance() {
  const value = readWebAppearance();
  if (value !== 'system') {
    document.documentElement.dataset.theme = value;
  } else delete document.documentElement.dataset.theme;
}

export type SettingsPage = 'general' | 'project';

export function SettingsDialog({
  initialPage,
  children,
  trigger,
  onClose,
}: {
  initialPage: SettingsPage;
  children: ReactNode;
  trigger: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const [page, setPage] = useState(initialPage);
  const [visitedProject, setVisitedProject] = useState(initialPage === 'project');
  const dialog = useRef<HTMLDialogElement>(null);
  const bridge = desktopBridge();
  const [theme, setTheme] = useState<Theme | undefined>(() =>
    bridge ? undefined : readWebAppearance(),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { onCancel, requestClose } = useModalDialog({
    dialog,
    trigger,
    onClose,
  });
  useEffect(() => {
    if (!bridge) {
      const sync = () => setTheme(readWebAppearance());
      window.addEventListener('storage', sync);
      return () => window.removeEventListener('storage', sync);
    }
    let live = true;
    void bridge
      .windowState()
      .then((result) => {
        if (live && result.ok) setTheme(result.value.themeSource);
        else if (live) setError('无法读取外观设置');
      })
      .catch(() => {
        if (live) setError('无法读取外观设置');
      });
    const off = bridge.onWindowState((state) => setTheme(state.themeSource));
    return () => {
      live = false;
      off();
    };
  }, [bridge]);

  async function choose(value: Theme) {
    setBusy(true);
    setError('');
    try {
      if (bridge) {
        const result = await bridge.setTheme(value);
        if (!result.ok) throw Error(result.code);
      } else {
        if (value === 'system') localStorage.removeItem(appearanceKey);
        else localStorage.setItem(appearanceKey, value);
        restoreWebAppearance();
      }
      setTheme(value);
    } catch {
      setError('无法保存外观设置，请检查本机存储权限。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog appearance-dialog"
      aria-labelledby="appearance-title"
      onCancel={onCancel}
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div>
        <header className="proj-dialog-head">
          <h2 id="appearance-title" tabIndex={-1}>
            设置
          </h2>
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="关闭设置"
            onClick={requestClose}
          >
            <Icon name="x-lg" size={16} />
          </button>
        </header>
        <div className="appearance-body">
          <nav aria-label="设置分类">
            <button
              type="button"
              aria-pressed={page === 'general'}
              onClick={() => setPage('general')}
            >
              <Icon name="gear" size={16} />
              通用设置
            </button>
            <button
              type="button"
              aria-pressed={page === 'project'}
              onClick={() => {
                setVisitedProject(true);
                setPage('project');
              }}
            >
              <Icon name="sliders" size={16} />
              工程设置
            </button>
          </nav>
          <section hidden={page !== 'general'}>
            <h3>通用设置</h3>
            <fieldset disabled={busy || !theme}>
              <legend>外观</legend>
              <div className="appearance-options">
                {options.map(([value, label, icon]) => (
                  <label key={value}>
                    <input
                      type="radio"
                      name="appearance"
                      checked={theme === value}
                      onChange={() => void choose(value)}
                    />
                    <Icon name={icon} size={19} />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
            {error && <p role="alert">{error}</p>}
          </section>
          {visitedProject && (
            <section hidden={page !== 'project'}>
              <h3>工程设置</h3>
              {children}
            </section>
          )}
        </div>
      </div>
    </dialog>
  );
}

export default function ProjectMenu({
  project,
  iconsOnly,
  closing,
  onCloseProject,
  onSettings,
}: {
  project?: Pick<ProjectInfo, 'name' | 'path'>;
  iconsOnly: boolean;
  closing: boolean;
  onSettings: (trigger: HTMLButtonElement | null) => void;
  onCloseProject: (trigger: HTMLButtonElement | null) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  async function help() {
    const bridge = desktopBridge();
    if (bridge) {
      const result = await bridge.openExternal(repository).catch(() => undefined);
      if (!result?.ok) {
        setFailed(true);
        return;
      }
    } else window.open(repository, '_blank', 'noopener,noreferrer');
    setOpen(false);
  }

  return (
    <div
      className="studio-side-footer"
      ref={root}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.preventDefault();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="studio-nav-item"
        aria-label="工程菜单"
        title="工程菜单"
        aria-expanded={open}
        aria-controls={open ? 'project-menu' : undefined}
        onClick={() => {
          setFailed(false);
          setOpen(!open);
        }}
      >
        <Icon name="gear" size={16} />
        {!iconsOnly && <span className="studio-nav-label">设置</span>}
      </button>
      {open && (
        <div
          id="project-menu"
          className="studio-menu project-menu"
          role="group"
          aria-label="工程操作"
        >
          <div className="project-menu-info">
            <strong>{project?.name ?? '正在读取工程…'}</strong>
            <span>{project?.path}</span>
          </div>
          <button
            type="button"
            className="studio-menu-item"
            disabled={closing}
            onClick={() => {
              setOpen(false);
              onCloseProject(trigger.current);
            }}
          >
            <Icon name="box-arrow-left" size={15} />
            {closing ? '正在关闭…' : '关闭工程'}
          </button>
          <button
            type="button"
            className="studio-menu-item"
            onClick={() => {
              setOpen(false);
              onSettings(trigger.current);
            }}
          >
            <Icon name="gear" size={15} />
            设置
          </button>
          <hr />
          <button type="button" className="studio-menu-item" onClick={() => void help()}>
            <Icon name="question-circle" size={15} />
            帮助
          </button>
          {failed && <span role="alert">无法打开项目仓库</span>}
        </div>
      )}
    </div>
  );
}
