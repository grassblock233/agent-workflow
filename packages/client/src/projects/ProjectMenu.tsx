import { useErrorToast } from '../primitives/SuccessToasts';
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
type Accent = DesktopWindowState['accent'];
const accents = [
  ['gray', '黑白灰'],
  ['green', '绿色'],
  ['blue', '蓝色'],
  ['purple', '紫色'],
] as const satisfies readonly [Accent, string][];
export const accentKey = 'weave.accent';

function readWebAccent(): Accent {
  try {
    const saved = localStorage.getItem(accentKey);
    return accents.find(([value]) => value === saved)?.[0] ?? 'gray';
  } catch {
    return 'gray';
  }
}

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
  document.documentElement.dataset.accent = readWebAccent();
  if (value !== 'system') {
    document.documentElement.dataset.theme = value;
  } else delete document.documentElement.dataset.theme;
}

export type SettingsPage = 'general' | 'project' | 'models';

export function SettingsDialog({
  initialPage,
  children,
  models,
  trigger,
  onClose,
}: {
  initialPage: SettingsPage;
  children: ReactNode;
  models: ReactNode;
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
  const [accent, setAccent] = useState<Accent | undefined>(() =>
    bridge ? undefined : readWebAccent(),
  );
  const [busy, setBusy] = useState(false);
  const report = useErrorToast();
  const { onCancel, requestClose } = useModalDialog({
    dialog,
    trigger,
    onClose,
  });
  useEffect(() => {
    if (!bridge) {
      const sync = () => {
        setTheme(readWebAppearance());
        setAccent(readWebAccent());
      };
      window.addEventListener('storage', sync);
      return () => window.removeEventListener('storage', sync);
    }
    const sync = (state: DesktopWindowState) => {
      setTheme(state.themeSource);
      setAccent(state.accent);
    };
    let live = true;
    void bridge
      .windowState()
      .then((result) => {
        if (live && result.ok) sync(result.value);
        else if (live) report('无法读取外观设置');
      })
      .catch(() => {
        if (live) report('无法读取外观设置');
      });
    const off = bridge.onWindowState(sync);
    return () => {
      live = false;
      off();
    };
  }, [bridge, report]);

  async function choose(value: Theme | Accent) {
    const isMode = value === 'system' || value === 'light' || value === 'dark';
    setBusy(true);
    try {
      if (bridge) {
        const result = await bridge.setTheme(value);
        if (!result.ok) throw Error(result.code);
      } else {
        const key = isMode ? appearanceKey : accentKey;
        if (value === 'system' || value === 'gray') localStorage.removeItem(key);
        else localStorage.setItem(key, value);
        restoreWebAppearance();
      }
      if (isMode) setTheme(value);
      else setAccent(value);
    } catch {
      report('无法保存外观设置，请检查本机存储权限。');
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
            <button type="button" aria-pressed={page === 'models'} onClick={() => setPage('models')}>
              <Icon name="cpu" size={16} />
              模型配置
            </button>
          </nav>
          <section hidden={page !== 'models'}>
            <h3>模型配置</h3>
            {models}
          </section>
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
            <fieldset disabled={busy || !accent}>
              <legend>主题色</legend>
              <div className="appearance-options accent-options">
                {accents.map(([value, label]) => (
                  <label key={value}>
                    <input
                      type="radio"
                      name="accent"
                      checked={accent === value}
                      onChange={() => void choose(value)}
                    />
                    <span className="accent-swatch" data-accent={value} aria-hidden="true">
                      {accent === value && <Icon name="check-lg" size={15} />}
                    </span>
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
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
  const report = useErrorToast();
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
        report('无法打开项目仓库');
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
        </div>
      )}
    </div>
  );
}
