import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

export type WindowRect = { x: number; y: number; width: number; height: number };
export type SavedWindowGeometry = WindowRect & { maximized: boolean };
export type WindowGeometryDefaults = {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
};

export const DEFAULT_WINDOW_GEOMETRY: WindowGeometryDefaults = {
  width: 1280,
  height: 840,
  minWidth: 900,
  minHeight: 600,
};

/** 窗口至少要有这部分可见，才视为仍位于可用工作区。 */
const VISIBLE_MIN_WIDTH = 96;
const VISIBLE_MIN_HEIGHT = 48;

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function sanitizeRect(raw: unknown): SavedWindowGeometry | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (!finite(value.x) || !finite(value.y) || !finite(value.width) || !finite(value.height))
    return undefined;
  if (value.width < 1 || value.height < 1) return undefined;
  return {
    x: Math.round(value.x),
    y: Math.round(value.y),
    width: Math.round(value.width),
    height: Math.round(value.height),
    maximized: value.maximized === true,
  };
}

function overlap(a: WindowRect, b: WindowRect): { width: number; height: number } {
  return {
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)),
  };
}

/** 保存的窗口矩形是否仍有足够区域位于任一显示器工作区。 */
export function isWindowVisibleOn(rect: WindowRect, workAreas: readonly WindowRect[]): boolean {
  return workAreas.some((area) => {
    const visible = overlap(rect, area);
    return visible.width >= VISIBLE_MIN_WIDTH && visible.height >= VISIBLE_MIN_HEIGHT;
  });
}

function clampSize(
  rect: WindowRect,
  area: WindowRect,
  defaults: WindowGeometryDefaults,
): { width: number; height: number } {
  const width = Math.min(Math.max(rect.width, defaults.minWidth), area.width);
  const height = Math.min(Math.max(rect.height, defaults.minHeight), area.height);
  return { width: Math.max(1, width), height: Math.max(1, height) };
}

/**
 * 在真实显示器工作区上恢复窗口位置与尺寸：
 * - 外接屏移除或位置越界时回落到重叠最多的工作区；没有可见区域时回落到主工作区居中。
 * - 恢复后的矩形保证完整位于所选工作区内；尺寸不小于最小尺寸且不超过工作区。
 */
export function resolveWindowBounds(
  saved: SavedWindowGeometry | undefined,
  workAreas: readonly WindowRect[],
  defaults: WindowGeometryDefaults = DEFAULT_WINDOW_GEOMETRY,
): WindowRect {
  const primary = workAreas[0] ?? {
    x: 0,
    y: 0,
    width: defaults.width,
    height: defaults.height,
  };
  if (!saved) {
    const width = Math.min(defaults.width, primary.width);
    const height = Math.min(defaults.height, primary.height);
    return {
      x: primary.x + Math.round((primary.width - width) / 2),
      y: primary.y + Math.round((primary.height - height) / 2),
      width,
      height,
    };
  }
  const candidate: SavedWindowGeometry = saved;
  if (!isWindowVisibleOn(candidate, workAreas)) {
    const { width, height } = clampSize(candidate, primary, defaults);
    return {
      x: primary.x + Math.round((primary.width - width) / 2),
      y: primary.y + Math.round((primary.height - height) / 2),
      width,
      height,
    };
  }
  const best = workAreas.reduce((chosen, area) => {
    const left = overlap(candidate, area);
    const right = overlap(candidate, chosen);
    return left.width * left.height > right.width * right.height ? area : chosen;
  }, workAreas[0]!);
  const { width, height } = clampSize(candidate, best, defaults);
  const x = Math.min(Math.max(candidate.x, best.x), best.x + best.width - width);
  const y = Math.min(Math.max(candidate.y, best.y), best.y + best.height - height);
  return { x, y, width, height };
}

export type StoredWindowGeometry = {
  welcome?: SavedWindowGeometry;
  projects: Record<string, SavedWindowGeometry>;
};

export function decodeWindowGeometry(raw: unknown): StoredWindowGeometry {
  const result: StoredWindowGeometry = { projects: {} };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return result;
  const value = raw as Record<string, unknown>;
  const welcome = sanitizeRect(value.welcome);
  if (welcome) result.welcome = welcome;
  if (value.projects && typeof value.projects === 'object' && !Array.isArray(value.projects)) {
    for (const [id, entry] of Object.entries(value.projects as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) continue;
      const rect = sanitizeRect(entry);
      if (rect) result.projects[id] = rect;
    }
  }
  return result;
}

/**
 * 按角色与工程 ID 保存窗口几何；欢迎页使用单独记录，工程窗口按工程 ID 区分。
 * 文件损坏或单条记录无效时忽略对应记录，不阻塞启动；写入失败只记录日志。
 */
export class WindowGeometryStore {
  private state: StoredWindowGeometry;

  constructor(
    readonly file: string,
    private readonly onError?: (event: string, fields: Record<string, string>) => void,
  ) {
    this.state = this.read();
  }

  private read(): StoredWindowGeometry {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { format?: unknown } & Record<
        string,
        unknown
      >;
      if (raw?.format !== 1) return { projects: {} };
      return decodeWindowGeometry(raw);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { projects: {} };
      this.onError?.('window.geometry.read_failed', {
        code: (error as NodeJS.ErrnoException)?.code ?? 'GEOMETRY_READ_FAILED',
      });
      return { projects: {} };
    }
  }

  welcome(): SavedWindowGeometry | undefined {
    return this.state.welcome;
  }

  project(projectId: string): SavedWindowGeometry | undefined {
    return this.state.projects[projectId];
  }

  get(role: 'welcome' | 'project', projectId?: string): SavedWindowGeometry | undefined {
    return role === 'welcome' ? this.state.welcome : projectId ? this.state.projects[projectId] : undefined;
  }

  set(role: 'welcome' | 'project', projectId: string | undefined, geometry: SavedWindowGeometry): void {
    if (role === 'welcome') this.state.welcome = geometry;
    else if (projectId) this.state.projects[projectId] = geometry;
    else return;
    this.persist();
  }

  private persist(): void {
    const temp = `${this.file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(
        temp,
        JSON.stringify({ format: 1, ...this.state }, null, 2) + '\n',
        { mode: 0o600 },
      );
      renameSync(temp, this.file);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // 临时文件清理失败不覆盖原始写入错误。
      }
      this.onError?.('window.geometry.write_failed', {
        code: (error as NodeJS.ErrnoException)?.code ?? 'GEOMETRY_WRITE_FAILED',
      });
    }
  }
}
