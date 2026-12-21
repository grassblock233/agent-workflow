import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DESKTOP_THEMES = ['system', 'light', 'dark'] as const;
export type DesktopTheme = (typeof DESKTOP_THEMES)[number];

export type DesktopAccent = import('../shared/bridge').WindowState['accent'];
export type DesktopConfig = { theme: DesktopTheme; accent: DesktopAccent };
export const DEFAULT_DESKTOP_CONFIG: DesktopConfig = { theme: 'system', accent: 'gray' };

export function isAccent(value: unknown): value is DesktopAccent {
  return value === 'gray' || value === 'green' || value === 'blue' || value === 'purple';
}

export type DesktopConfigLoad =
  | { ok: true; value: DesktopConfig }
  | { ok: false; code: 'CONFIG_CORRUPT' | 'CONFIG_UNREADABLE'; path: string };

export function isTheme(value: unknown): value is DesktopTheme {
  return typeof value === 'string' && (DESKTOP_THEMES as readonly string[]).includes(value);
}

function readConfig(file: string): DesktopConfigLoad {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, value: { ...DEFAULT_DESKTOP_CONFIG } };
    }
    return { ok: false, code: 'CONFIG_UNREADABLE', path: file };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'CONFIG_CORRUPT', path: file };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'CONFIG_CORRUPT', path: file };
  }
  const { theme, accent } = parsed as Record<string, unknown>;
  if ((theme !== undefined && !isTheme(theme)) || (accent !== undefined && !isAccent(accent))) {
    return { ok: false, code: 'CONFIG_CORRUPT', path: file };
  }
  return {
    ok: true,
    value: { theme: theme ?? DEFAULT_DESKTOP_CONFIG.theme, accent: accent ?? DEFAULT_DESKTOP_CONFIG.accent },
  };
}

/**
 * 读取 desktop.json。文件损坏时保留原件并报告错误，不把缺失字段或空对象写回；
 * 在重新加载成功前 save() 会拒绝写入。
 */
export class DesktopConfigStore {
  private loaded: DesktopConfigLoad;

  constructor(readonly file: string) {
    this.loaded = readConfig(file);
  }

  get ok(): boolean {
    return this.loaded.ok;
  }

  get value(): DesktopConfig {
    return this.loaded.ok ? this.loaded.value : { ...DEFAULT_DESKTOP_CONFIG };
  }

  get code(): string | undefined {
    return this.loaded.ok ? undefined : this.loaded.code;
  }

  reload(): DesktopConfigLoad {
    this.loaded = readConfig(this.file);
    return this.loaded;
  }

  save(next: Partial<DesktopConfig>): void {
    if (!this.loaded.ok) throw Error('CONFIG_CORRUPT_PRESERVED');
    const { theme, accent } = { ...this.loaded.value, ...next };
    if (!isTheme(theme) || !isAccent(accent)) throw Error('INVALID_CONFIG');
    const value: DesktopConfig = { theme, accent };
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, this.file);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // 临时文件清理失败不覆盖原始写入错误。
      }
      throw error;
    }
    this.loaded = { ok: true, value };
  }
}
