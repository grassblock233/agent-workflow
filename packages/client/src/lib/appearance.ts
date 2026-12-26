/**
 * 外观解析、应用与系统主题订阅。启动脚本与运行时代码共享这里的纯解析规则：
 * 输入只有模式偏好、主题色偏好与系统是否偏暗，输出写入根元素的 `.dark` 与 `data-accent`。
 */

export type AppearanceMode = 'light' | 'dark' | 'system';
export type AccentName = 'gray' | 'green' | 'blue' | 'purple';

export type ResolvedAppearance = {
  colorScheme: 'light' | 'dark';
  accent: AccentName;
};

export type AppearanceInput = {
  mode: unknown;
  accent: unknown;
  systemDark: boolean;
};

export const APPEARANCE_KEY = 'weave.appearance';
export const ACCENT_KEY = 'weave.accent';

export const APPEARANCE_MODES: readonly { value: AppearanceMode; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

export const ACCENTS: readonly { value: AccentName; label: string }[] = [
  { value: 'gray', label: '黑白灰' },
  { value: 'green', label: '绿色' },
  { value: 'blue', label: '蓝色' },
  { value: 'purple', label: '紫色' },
];

export function normalizeMode(value: unknown): AppearanceMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function normalizeAccent(value: unknown): AccentName {
  return value === 'green' || value === 'blue' || value === 'purple' ? value : 'gray';
}

/** 纯规则：模式与主题色决定 `.dark`、`data-accent` 与 `color-scheme`。 */
export function resolveAppearance(input: AppearanceInput): ResolvedAppearance {
  const mode = normalizeMode(input.mode);
  const accent = normalizeAccent(input.accent);
  const dark = mode === 'dark' || (mode === 'system' && input.systemDark === true);
  return { colorScheme: dark ? 'dark' : 'light', accent };
}

/** 把解析结果写到根元素。`.dark` 是暗色变体的唯一依据，`data-accent` 只选择强调色。 */
export function applyAppearance(root: HTMLElement, resolved: ResolvedAppearance): void {
  root.classList.toggle('dark', resolved.colorScheme === 'dark');
  root.dataset.accent = resolved.accent;
}

type ReadableStorage = Pick<Storage, 'getItem'>;

function safeStorage(): ReadableStorage | undefined {
  try {
    if (typeof window === 'undefined') return undefined;
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function readStoredMode(storage: ReadableStorage | undefined = safeStorage()): AppearanceMode {
  try {
    return normalizeMode(storage?.getItem(APPEARANCE_KEY));
  } catch {
    return 'system';
  }
}

export function readStoredAccent(storage: ReadableStorage | undefined = safeStorage()): AccentName {
  try {
    return normalizeAccent(storage?.getItem(ACCENT_KEY));
  } catch {
    return 'gray';
  }
}

export function readWebAppearance(): AppearanceMode {
  return readStoredMode();
}

export function readWebAccent(): AccentName {
  return readStoredAccent();
}

function safeMatchMedia(query: string): MediaQueryList | undefined {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    return window.matchMedia(query);
  } catch {
    return undefined;
  }
}

export function systemPrefersDark(): boolean {
  return safeMatchMedia('(prefers-color-scheme: dark)')?.matches ?? false;
}

/** 读取 Web 本地偏好并应用；返回解析结果。 */
export function restoreWebAppearance(root?: HTMLElement): ResolvedAppearance {
  const resolved = resolveAppearance({
    mode: readStoredMode(),
    accent: readStoredAccent(),
    systemDark: systemPrefersDark(),
  });
  const target = root ?? (typeof document === 'undefined' ? undefined : document.documentElement);
  if (target) applyAppearance(target, resolved);
  return resolved;
}

/**
 * Web 外观订阅：同源标签页偏好变化与系统配色变化都会重新解析并应用。
 * 返回值用于清理监听。
 */
export function watchWebAppearance(onChange?: (resolved: ResolvedAppearance) => void): () => void {
  const refresh = () => {
    const resolved = restoreWebAppearance();
    onChange?.(resolved);
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === APPEARANCE_KEY || event.key === ACCENT_KEY) refresh();
  };
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener('storage', onStorage);
  const media = safeMatchMedia('(prefers-color-scheme: dark)');
  media?.addEventListener('change', refresh);
  refresh();
  return () => {
    window.removeEventListener('storage', onStorage);
    media?.removeEventListener('change', refresh);
  };
}

/** 桌面端以主进程推送的窗口状态为准：`theme` 是系统/主进程当前生效配色。 */
export function applyDesktopAppearance(state: {
  themeSource: AppearanceMode;
  theme: 'light' | 'dark';
  accent: AccentName;
}): ResolvedAppearance {
  const resolved = resolveAppearance({
    mode: state.themeSource,
    accent: state.accent,
    systemDark: state.theme === 'dark',
  });
  if (typeof document !== 'undefined') applyAppearance(document.documentElement, resolved);
  return resolved;
}
