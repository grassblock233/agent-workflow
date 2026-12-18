import { watch, type FSWatcher } from 'node:fs';
import type { SkillDiagnostic } from '@weave/skill';

export type RootWatcherOptions = {
  /** Quiet period that merges rapid events; defaults to 250ms. */
  settleMs?: number;
  signal?: AbortSignal;
  onChange: (changedRoots: readonly string[]) => void;
  onDiagnostic?: (diagnostic: SkillDiagnostic) => void;
};

export type RootWatcher = {
  close(): void;
  readonly active: boolean;
};

const DEFAULT_SETTLE_MS = 250;

/**
 * Watch skill roots with fs.watch and merge events into one rescan callback.
 * Listeners are never followed; watcher failures become diagnostics and leave
 * manual refresh available. Recursive watching falls back to top-level events
 * when the platform rejects the recursive option.
 */
export function watchRoots(roots: readonly string[], options: RootWatcherOptions): RootWatcher {
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  if (!Number.isFinite(settleMs) || settleMs < 0) throw new TypeError('watchRoots: settleMs must be a non-negative finite number');
  if (options.signal?.aborted === true) return { close() {}, active: false };
  const watchers: FSWatcher[] = [];
  const changed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;

  const report = (root: string, phase: 'watch' | 'error', error: unknown): void => {
    if (!active) return;
    options.onDiagnostic?.({
      code: 'SKILL_WATCH_FAILED',
      message: `cannot watch skill root "${root}" (${phase}): ${error instanceof Error ? error.message : String(error)}`,
      path: root,
      retryable: true,
    });
  };

  const schedule = (root: string): void => {
    if (!active) return;
    changed.add(root);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      const rootsChanged = [...changed];
      changed.clear();
      if (active && rootsChanged.length > 0) options.onChange(rootsChanged);
    }, settleMs);
  };

  const close = (): void => {
    if (!active) return;
    active = false;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // Closing an already closed watcher is harmless.
      }
    }
    watchers.length = 0;
  };

  for (const root of roots) {
    try {
      let watcher: FSWatcher;
      try {
        watcher = watch(root, { recursive: true }, () => schedule(root));
      } catch (recursiveError) {
        try {
          watcher = watch(root, () => schedule(root));
        } catch (fallbackError) {
          report(root, 'watch', fallbackError ?? recursiveError);
          continue;
        }
      }
      watcher.on('error', (error) => report(root, 'error', error));
      watchers.push(watcher);
    } catch (error) {
      report(root, 'watch', error);
    }
  }

  const onAbort = (): void => close();
  if (options.signal !== undefined) options.signal.addEventListener('abort', onAbort, { once: true });
  return {
    close,
    get active() {
      return active;
    },
  };
}
