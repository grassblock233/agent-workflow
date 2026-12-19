import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  workspaceApi,
  type TerminalCloseResult,
  type TerminalSummary,
} from '../api/workspace';
import type { RequestError } from '../api';

export type TerminalPanelProps = {
  projectId: string;
  /**
   * 面板是否处于可交互状态。默认 true；工作台若让面板保持挂载并隐藏，可传 false。
   * 即使不传，面板也会在首次真正可见时自动创建会话。
   */
  active?: boolean;
};

type StreamPhase = 'idle' | 'connecting' | 'online' | 'reconnecting' | 'exited' | 'error';
type Notice = { kind: 'info' | 'warning' | 'error'; text: string };
type InputChunk = { data: string; seq: number };
type InputState = { queue: InputChunk[]; sending: boolean; seq: number };
type OutputPayload = { seq: number; type: 'output'; data: string };
type ExitPayload = { seq: number; type: 'exit'; code: number; signal?: number };
type GapPayload = {
  type: 'gap';
  reason: 'truncated' | 'ahead';
  requested: number;
  from: number;
  to: number;
};
type ClosedPayload = { type: 'closed'; id: string; processEnded: boolean };

const SELECTION_PREFIX = 'weave.terminal.selected.';

function selectionKey(projectId: string) {
  return SELECTION_PREFIX + projectId;
}

function readStoredSelection(projectId: string): string | undefined {
  try {
    return sessionStorage.getItem(selectionKey(projectId)) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeStoredSelection(projectId: string, id: string) {
  try {
    sessionStorage.setItem(selectionKey(projectId), id);
  } catch {
    // 无存储可用时只保留内存选择。
  }
}

function clearStoredSelection(projectId: string) {
  try {
    sessionStorage.removeItem(selectionKey(projectId));
  } catch {
    // 忽略。
  }
}

function parsePayload<T>(event: Event): T | undefined {
  const data = (event as MessageEvent).data;
  if (typeof data !== 'string') return undefined;
  try {
    return JSON.parse(data) as T;
  } catch {
    return undefined;
  }
}

function describeError(error: unknown, fallback: string): string {
  const failure = error as RequestError | undefined;
  const code = failure?.code;
  const raw = typeof failure?.message === 'string' ? failure.message : '';
  const detail = raw.replace(/^[A-Z][A-Z0-9_]{2,}\s+/, '').trim();
  switch (code) {
    case 'PROJECT_NOT_FOUND':
    case 'PROJECT_DIRECTORY_INVALID':
    case 'PROJECT_CLOSED':
      return '工程已关闭或目录不可用，无法使用终端。';
    case 'TERMINAL_INTERPRETER_UNAVAILABLE':
      return '无法启动 shell 解释器，请检查系统 shell 配置后重试。';
    case 'TERMINAL_SPAWN_FAILED':
      return '终端启动失败' + (detail ? '：' + detail : '。');
    case 'TERMINAL_LIMIT_REACHED':
      return '终端会话数量已达上限，请先关闭不需要的会话。';
    case 'TERMINAL_HOST_STOPPING':
      return '本机服务正在停止，暂时无法新建终端。';
    case 'TERMINAL_NOT_FOUND':
      return '终端会话不存在或不属于当前工程。';
    case 'TERMINAL_EXITED':
      return '终端进程已结束，输入未发送。';
    case 'TERMINAL_INPUT_UNCERTAIN':
      return '输入结果未确认，已停止自动重发；连接恢复后请重新连接终端再继续输入。';
    case 'SESSION_REQUIRED':
      return '会话校验失败，请刷新页面后重试。';
    case 'NETWORK_UNAVAILABLE':
      return '无法连接本机服务，请稍后重试。';
    default:
      return detail || fallback;
  }
}

function isVisibleElement(element: HTMLElement | null): boolean {
  if (!element) return false;
  if (typeof element.getClientRects === 'function' && element.getClientRects().length === 0)
    return false;
  return element.offsetWidth > 0 && element.offsetHeight > 0;
}

const styles = `
.weave-terminal { display: flex; flex-direction: column; gap: 6px; height: 100%; min-height: 180px; min-width: 0; font-size: 12.5px; color: inherit; }
.weave-terminal *, .weave-terminal *::before, .weave-terminal *::after { box-sizing: border-box; }
.weave-terminal button, .weave-terminal select { font: inherit; color: inherit; }
.weave-terminal-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; flex: none; }
.weave-terminal-status { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
.weave-terminal-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--text-muted, #8b949e); flex: none; }
.weave-terminal-dot[data-phase="online"] { background: #22c55e; }
.weave-terminal-dot[data-phase="connecting"], .weave-terminal-dot[data-phase="reconnecting"] { background: #f59e0b; }
.weave-terminal-dot[data-phase="exited"] { background: #6b7280; }
.weave-terminal-dot[data-phase="error"] { background: #ef4444; }
.weave-terminal-degraded { font-size: 11px; padding: 0 6px; border-radius: 999px; border: 1px solid var(--warning-border, rgba(180,83,9,.45)); color: var(--warning-text, #b45309); white-space: nowrap; }
.weave-terminal-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.weave-terminal-select { max-width: 190px; min-width: 84px; border: 1px solid var(--border, rgba(127,127,127,.35)); background: var(--surface-2, transparent); border-radius: 6px; padding: 2px 6px; }
.weave-terminal-btn { border: 1px solid var(--border, rgba(127,127,127,.35)); background: var(--surface-2, transparent); border-radius: 6px; padding: 2px 9px; cursor: pointer; white-space: nowrap; line-height: 1.5; }
.weave-terminal-btn:hover:not(:disabled) { background: var(--surface-hover, rgba(127,127,127,.14)); }
.weave-terminal-btn:disabled { opacity: .5; cursor: not-allowed; }
.weave-terminal select:focus-visible, .weave-terminal-btn:focus-visible { outline: 2px solid var(--focus, #3b82f6); outline-offset: 1px; }
.weave-terminal-banner { flex: none; display: flex; align-items: flex-start; gap: 8px; justify-content: space-between; border-radius: 6px; padding: 6px 8px; border: 1px solid var(--border, rgba(127,127,127,.3)); background: var(--surface-2, rgba(127,127,127,.08)); }
.weave-terminal-banner[data-kind="error"] { border-color: var(--danger-border, rgba(220,38,38,.4)); background: var(--danger-bg, rgba(220,38,38,.1)); }
.weave-terminal-banner[data-kind="warning"] { border-color: var(--warning-border, rgba(180,83,9,.45)); background: var(--warning-bg, rgba(180,83,9,.1)); }
.weave-terminal-banner span { min-width: 0; overflow-wrap: anywhere; }
.weave-terminal-banner-actions { display: flex; gap: 6px; flex: none; flex-wrap: wrap; justify-content: flex-end; }
.weave-terminal-confirm { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; border-radius: 6px; padding: 6px 8px; border: 1px solid var(--warning-border, rgba(180,83,9,.45)); background: var(--warning-bg, rgba(180,83,9,.1)); }
.weave-terminal-confirm-actions { display: flex; gap: 6px; flex: none; }
.weave-terminal-body { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 6px; }
.weave-terminal-empty, .weave-terminal-loading { margin: 0; padding: 14px 4px; opacity: .78; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.weave-terminal-host { flex: 1 1 auto; min-height: 120px; width: 100%; border: 1px solid var(--border, rgba(127,127,127,.3)); border-radius: 8px; background: #0f1419; overflow: hidden; }
.weave-terminal-host.is-empty { display: none; }
.weave-terminal-host .xterm { height: 100%; }
.weave-terminal-host .xterm-viewport { overflow-y: auto; }
@media (prefers-reduced-motion: reduce) { .weave-terminal * { transition: none !important; animation: none !important; } }
`;

/**
 * 自包含交互式终端面板：会话选择/新建/关闭、ANSI 渲染、键盘与粘贴输入、窗口自适应。
 * 会话及其进程由本机服务托管；面板收起、切换工作流或进入子图不会结束会话。
 */
export default function TerminalPanel({ projectId, active = true }: TerminalPanelProps) {
  const [terminals, setTerminals] = useState<TerminalSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [closingId, setClosingId] = useState<string | undefined>(undefined);
  const [pendingCloseId, setPendingCloseId] = useState<string | undefined>(undefined);
  const [phase, setPhase] = useState<StreamPhase>('idle');
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [inputBlocked, setInputBlocked] = useState(false);

  const rootRef = useRef<HTMLElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | undefined>(undefined);
  const fitRef = useRef<FitAddon | undefined>(undefined);
  const esRef = useRef<EventSource | undefined>(undefined);
  const verifyTimerRef = useRef<number | undefined>(undefined);
  const resizeObserverRef = useRef<ResizeObserver | undefined>(undefined);
  const resizeStateRef = useRef<{ timer?: number; last?: { cols: number; rows: number } }>({});
  const rafRef = useRef<number | undefined>(undefined);

  const projectRef = useRef(projectId);
  const terminalsRef = useRef<TerminalSummary[]>([]);
  const selectedIdRef = useRef<string | undefined>(undefined);
  const loadingRef = useRef(true);
  const activeRef = useRef(active);
  const listLoadedRef = useRef(false);
  const listGenerationRef = useRef(0);
  const autoCreatedRef = useRef(false);
  const creatingRef = useRef(false);
  const closingRef = useRef(false);
  const mountedRef = useRef(true);
  const phaseRef = useRef<StreamPhase>('idle');
  const exitedRef = useRef(false);
  const lastSeqRef = useRef(0);
  const resyncRef = useRef(0);
  const inputBlockedRef = useRef(false);
  const inputRef = useRef<InputState>({ queue: [], sending: false, seq: 0 });

  projectRef.current = projectId;
  terminalsRef.current = terminals;
  activeRef.current = active;
  loadingRef.current = loading;
  selectedIdRef.current = selectedId;

  // 面板始终用到的稳定回调；effect 通过 ref 调用，避免依赖变化导致重建终端。
  const openStreamRef = useRef<(project: string, terminalId: string, after: number) => void>(
    () => {},
  );
  const refreshListRef = useRef<() => Promise<void>>(async () => {});
  const createSessionRef = useRef<() => Promise<void>>(async () => {});
  const maybeAutoCreateRef = useRef<() => void>(() => {});
  const queueInputRef = useRef<(data: string) => void>(() => {});
  const scheduleResizeRef = useRef<(cols: number, rows: number) => void>(() => {});

  const closeStream = () => {
    if (verifyTimerRef.current !== undefined) {
      window.clearTimeout(verifyTimerRef.current);
      verifyTimerRef.current = undefined;
    }
    const es = esRef.current;
    esRef.current = undefined;
    if (es) {
      try {
        es.close();
      } catch {
        // 已关闭。
      }
    }
  };

  const writeOutput = (data: string) => {
    const term = termRef.current;
    if (!term) return;
    try {
      term.write(data);
    } catch {
      // 终端销毁后忽略迟到输出。
    }
  };

  const updateTerminalSummary = (id: string, exit?: { code: number; signal?: number }) => {
    const next = terminalsRef.current.map((entry) =>
      entry.id === id
        ? {
            ...entry,
            status: 'exited' as const,
            ...(exit
              ? {
                  exit: {
                    code: exit.code,
                    ...(exit.signal ? { signal: exit.signal } : {}),
                    at: Date.now(),
                  },
                }
              : {}),
          }
        : entry,
    );
    terminalsRef.current = next;
    setTerminals(next);
  };

  const applyList = (next: TerminalSummary[], initial: boolean) => {
    terminalsRef.current = next;
    setTerminals(next);
    const project = projectRef.current;
    let chosen = selectedIdRef.current;
    if (!chosen || !next.some((entry) => entry.id === chosen)) {
      const stored = initial ? readStoredSelection(project) : undefined;
      const storedMatch = stored && next.some((entry) => entry.id === stored) ? stored : undefined;
      chosen =
        storedMatch ?? next.find((entry) => entry.status === 'running')?.id ?? next[0]?.id;
    }
    if (chosen !== selectedIdRef.current) {
      selectedIdRef.current = chosen;
      setSelectedId(chosen);
    }
    if (chosen) writeStoredSelection(project, chosen);
    else if (initial) clearStoredSelection(project);
    if (next.length > 0) autoCreatedRef.current = true;
  };

  const closeTerminalResources = () => {
    if (resizeStateRef.current.timer !== undefined) {
      window.clearTimeout(resizeStateRef.current.timer);
      resizeStateRef.current.timer = undefined;
    }
    resizeStateRef.current.last = undefined;
    if (rafRef.current !== undefined) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = undefined;
    }
    closeStream();
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = undefined;
    const term = termRef.current;
    termRef.current = undefined;
    fitRef.current = undefined;
    if (term) {
      try {
        term.dispose();
      } catch {
        // 已销毁。
      }
    }
    const host = hostRef.current;
    if (host) {
      try {
        host.replaceChildren();
      } catch {
        // 忽略。
      }
    }
    inputRef.current = { queue: [], sending: false, seq: 0 };
    lastSeqRef.current = 0;
    exitedRef.current = false;
    inputBlockedRef.current = false;
    resyncRef.current = 0;
    phaseRef.current = 'idle';
    if (mountedRef.current) setPhase('idle');
  };

  const openStream = (project: string, terminalId: string, after: number) => {
    if (!mountedRef.current) return;
    closeStream();
    exitedRef.current = false;
    if (termRef.current) termRef.current.options.disableStdin = true;
    phaseRef.current = 'connecting';
    setPhase('connecting');
    let es: EventSource;
    try {
      es = new EventSource(workspaceApi.terminalEventsUrl(project, terminalId, after));
    } catch (error) {
      phaseRef.current = 'error';
      setPhase('error');
      setNotice({ kind: 'error', text: describeError(error, '无法连接终端事件流。') });
      return;
    }
    esRef.current = es;
    es.onopen = () => {
      if (esRef.current !== es) return;
      const wasReconnecting = phaseRef.current === 'reconnecting';
      phaseRef.current = 'online';
      setPhase('online');
      if (inputBlockedRef.current) {
        inputBlockedRef.current = false;
        setInputBlocked(false);
        if (termRef.current) termRef.current.options.disableStdin = false;
        setNotice({
          kind: 'warning',
          text: '连接已恢复；之前未确认的输入不会自动重发。',
        });
      } else if (wasReconnecting) {
        setNotice(undefined);
      }
      if (termRef.current && !exitedRef.current) termRef.current.options.disableStdin = false;
    };
    es.addEventListener('output', (event) => {
      if (esRef.current !== es) return;
      const payload = parsePayload<OutputPayload>(event);
      if (!payload || typeof payload.data !== 'string') return;
      lastSeqRef.current = Math.max(lastSeqRef.current, payload.seq || 0);
      writeOutput(payload.data);
    });
    es.addEventListener('exit', (event) => {
      if (esRef.current !== es) return;
      const payload = parsePayload<ExitPayload>(event);
      if (payload && typeof payload.seq === 'number')
        lastSeqRef.current = Math.max(lastSeqRef.current, payload.seq);
      exitedRef.current = true;
      phaseRef.current = 'exited';
      setPhase('exited');
      const term = termRef.current;
      if (term) {
        term.options.disableStdin = true;
        const code = payload && typeof payload.code === 'number' ? payload.code : undefined;
        const signal = payload?.signal;
        term.write(
          '\r\n\x1b[2m[终端进程已结束' +
            (code !== undefined ? '，退出码 ' + code : '') +
            (signal ? '，信号 ' + signal : '') +
            ']\x1b[0m\r\n',
        );
      }
      closeStream();
      updateTerminalSummary(terminalId, {
        code: payload && typeof payload.code === 'number' ? payload.code : 0,
        ...(payload?.signal ? { signal: payload.signal } : {}),
      });
      setNotice({
        kind: 'info',
        text:
          '终端进程已结束' +
          (payload && typeof payload.code === 'number' ? '（退出码 ' + payload.code + '）' : '') +
          '，可查看剩余输出或新建终端。',
      });
    });
    es.addEventListener('closed', (event) => {
      if (esRef.current !== es) return;
      const payload = parsePayload<ClosedPayload>(event);
      exitedRef.current = true;
      phaseRef.current = 'exited';
      setPhase('exited');
      if (termRef.current) termRef.current.options.disableStdin = true;
      closeStream();
      inputRef.current = { queue: [], sending: false, seq: inputRef.current.seq };
      setNotice(
        payload && !payload.processEnded
          ? {
              kind: 'warning',
              text: '已断开连接，但终端进程未结束；请查看清理失败提示并稍后重试关闭。',
            }
          : { kind: 'info', text: '终端会话已关闭。' },
      );
      void refreshListRef.current();
    });
    es.addEventListener('gap', (event) => {
      if (esRef.current !== es) return;
      const payload = parsePayload<GapPayload>(event);
      if (!payload) return;
      if (payload.reason === 'truncated') {
        writeOutput('\r\n\x1b[2m[较早输出已截断，仅保留最近缓冲]\x1b[0m\r\n');
        setNotice({
          kind: 'info',
          text: '较早输出已截断，当前仅显示最近缓冲内容。',
        });
        return;
      }
      // 游标越过服务端已产生事件：从头重新同步，避免错位或重复。
      if (resyncRef.current < 2) {
        resyncRef.current += 1;
        lastSeqRef.current = 0;
        if (termRef.current) {
          try {
            termRef.current.reset();
          } catch {
            // 忽略。
          }
        }
        setNotice({ kind: 'info', text: '输出游标失效，已重新同步终端刷新缓冲。' });
        openStream(project, terminalId, 0);
      } else {
        setNotice({ kind: 'error', text: '终端输出游标失效，请重新连接终端。' });
      }
    });
    es.onerror = () => {
      if (esRef.current !== es || exitedRef.current) return;
      phaseRef.current = 'reconnecting';
      setPhase('reconnecting');
      if (termRef.current) termRef.current.options.disableStdin = true;
      setNotice({
        kind: 'warning',
        text: '终端连接中断，已停止发送输入；正在尝试恢复连接…',
      });
      if (verifyTimerRef.current === undefined) {
        // EventSource 会自行带 Last-Event-ID 重连；另外核对会话是否仍存在，避免对已关闭会话反复重连。
        verifyTimerRef.current = window.setTimeout(() => {
          verifyTimerRef.current = undefined;
          void verifySession(project, terminalId, es);
        }, 700);
      }
    };
  };

  const verifySession = async (project: string, terminalId: string, es: EventSource) => {
    if (!mountedRef.current || esRef.current !== es) return;
    try {
      const result = await workspaceApi.terminalList(project);
      if (!mountedRef.current || esRef.current !== es || projectRef.current !== project) return;
      const found = result.terminals.find((entry) => entry.id === terminalId);
      if (!found) {
        closeStream();
        exitedRef.current = true;
        phaseRef.current = 'exited';
        setPhase('exited');
        if (termRef.current) termRef.current.options.disableStdin = true;
        applyList(result.terminals, false);
        setNotice({ kind: 'warning', text: '终端会话已结束或已关闭。' });
        return;
      }
      if (found.status === 'exited') {
        // 服务端记录为已结束但流未送达退出事件：按当前游标重新订阅，补读剩余事件。
        openStream(project, terminalId, lastSeqRef.current);
      }
    } catch {
      if (!mountedRef.current || esRef.current !== es) return;
      if (verifyTimerRef.current === undefined) {
        verifyTimerRef.current = window.setTimeout(() => {
          verifyTimerRef.current = undefined;
          void verifySession(project, terminalId, es);
        }, 2500);
      }
    }
  };

  const reconnect = () => {
    const id = selectedIdRef.current;
    if (!id) return;
    inputBlockedRef.current = false;
    setInputBlocked(false);
    if (termRef.current && !exitedRef.current) termRef.current.options.disableStdin = true;
    inputRef.current = { queue: [], sending: false, seq: inputRef.current.seq };
    setNotice(undefined);
    openStreamRef.current(projectRef.current, id, lastSeqRef.current);
  };

  const scheduleResize = (cols: number, rows: number) => {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;
    const last = resizeStateRef.current.last;
    if (last && last.cols === cols && last.rows === rows) return;
    if (resizeStateRef.current.timer !== undefined)
      window.clearTimeout(resizeStateRef.current.timer);
    resizeStateRef.current.timer = window.setTimeout(() => {
      resizeStateRef.current.timer = undefined;
      const id = selectedIdRef.current;
      if (!id || exitedRef.current || phaseRef.current === 'exited' || phaseRef.current === 'idle')
        return;
      const previous = resizeStateRef.current.last;
      if (previous && previous.cols === cols && previous.rows === rows) return;
      resizeStateRef.current.last = { cols, rows };
      workspaceApi.terminalResize(projectRef.current, id, cols, rows).catch(() => {
        // 尺寸同步失败不打断交互；下次 fit 会再试。
        resizeStateRef.current.last = undefined;
      });
    }, 120);
  };

  const pumpInput = () => {
    const input = inputRef.current;
    if (input.sending || input.queue.length === 0) return;
    const id = selectedIdRef.current;
    const project = projectRef.current;
    if (!id || exitedRef.current || phaseRef.current !== 'online' || inputBlockedRef.current) {
      input.queue.length = 0;
      return;
    }
    const next = input.queue.shift()!;
    input.sending = true;
    workspaceApi.terminalInput(project, id, next.data, next.seq).then(
      () => {
        input.sending = false;
        if (
          inputRef.current === input &&
          selectedIdRef.current === id &&
          projectRef.current === project &&
          !inputBlockedRef.current
        )
          pumpInput();
      },
      (error: unknown) => {
        input.sending = false;
        if (
          inputRef.current !== input ||
          selectedIdRef.current !== id ||
          projectRef.current !== project
        )
          return;
        const failure = error as RequestError;
        input.queue.length = 0;
        if (failure?.code === 'TERMINAL_EXITED') {
          setNotice({ kind: 'warning', text: '终端进程已结束，输入未发送。' });
          return;
        }
        if (
          failure?.code === 'TERMINAL_INPUT_UNCERTAIN' ||
          failure?.code === 'NETWORK_UNAVAILABLE' ||
          failure?.code === undefined
        ) {
          // 无法确认是否送达：不自动重发，停止后续输入并提示重新连接。
          inputBlockedRef.current = true;
          setInputBlocked(true);
          if (termRef.current) termRef.current.options.disableStdin = true;
          setNotice({
            kind: 'error',
            text: '输入结果未确认，已停止自动重发；请重新连接终端后再继续输入。',
          });
          return;
        }
        if (failure?.status === 404) {
          setNotice({ kind: 'warning', text: '终端会话已不存在，输入未发送。' });
          void refreshListRef.current();
          return;
        }
        setNotice({
          kind: 'error',
          text: '输入发送失败：' + describeError(error, '请重新连接终端后再试'),
        });
      },
    );
  };

  const queueInput = (data: string) => {
    if (!data) return;
    const id = selectedIdRef.current;
    if (!id || exitedRef.current || phaseRef.current !== 'online' || inputBlockedRef.current)
      return;
    const input = inputRef.current;
    input.seq += 1;
    input.queue.push({ data, seq: input.seq });
    pumpInput();
  };

  const createSize = (): { cols: number; rows: number } => {
    try {
      const fit = fitRef.current;
      const host = hostRef.current;
      if (fit && host && host.offsetWidth > 0 && host.offsetHeight > 0) {
        const dims = fit.proposeDimensions();
        if (dims && dims.cols >= 2 && dims.rows >= 1)
          return {
            cols: Math.min(1000, Math.max(2, dims.cols)),
            rows: Math.min(1000, Math.max(1, dims.rows)),
          };
      }
    } catch {
      // 使用默认尺寸。
    }
    return { cols: 80, rows: 24 };
  };

  const createSession = async () => {
    if (creatingRef.current || !mountedRef.current) return;
    const project = projectRef.current;
    creatingRef.current = true;
    setCreating(true);
    try {
      const summary = await workspaceApi.terminalCreate(project, createSize());
      if (!mountedRef.current) {
        // 面板已卸载：回收刚创建的会话，避免遗留进程。
        void workspaceApi.terminalClose(project, summary.id).catch(() => undefined);
        return;
      }
      if (projectRef.current !== project) {
        void workspaceApi.terminalClose(project, summary.id).catch(() => undefined);
        return;
      }
      const next = [...terminalsRef.current.filter((entry) => entry.id !== summary.id), summary];
      terminalsRef.current = next;
      setTerminals(next);
      autoCreatedRef.current = true;
      selectedIdRef.current = summary.id;
      setSelectedId(summary.id);
      writeStoredSelection(project, summary.id);
      setNotice(undefined);
    } catch (error) {
      if (mountedRef.current && projectRef.current === project) {
        setNotice({ kind: 'error', text: describeError(error, '无法启动终端，请稍后重试。') });
      }
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) setCreating(false);
    }
  };

  const refreshList = async () => {
    const project = projectRef.current;
    const generation = listGenerationRef.current;
    try {
      const result = await workspaceApi.terminalList(project);
      if (
        !mountedRef.current ||
        projectRef.current !== project ||
        listGenerationRef.current !== generation
      )
        return;
      listLoadedRef.current = true;
      applyList(result.terminals, false);
      setListError(undefined);
    } catch (error) {
      if (
        mountedRef.current &&
        projectRef.current === project &&
        listGenerationRef.current === generation
      )
        setListError(describeError(error, '无法读取终端会话，请稍后重试。'));
    } finally {
      if (
        mountedRef.current &&
        projectRef.current === project &&
        listGenerationRef.current === generation
      ) {
        loadingRef.current = false;
        setLoading(false);
        maybeAutoCreateRef.current();
      }
    }
  };

  const maybeAutoCreate = () => {
    if (!mountedRef.current) return;
    if (autoCreatedRef.current || creatingRef.current) return;
    if (!activeRef.current) return;
    if (loadingRef.current || !listLoadedRef.current) return;
    if (terminalsRef.current.length > 0) {
      autoCreatedRef.current = true;
      return;
    }
    if (!isVisibleElement(rootRef.current)) return;
    autoCreatedRef.current = true;
    void createSessionRef.current();
  };

  const selectSession = (id: string) => {
    if (!id || id === selectedIdRef.current) return;
    setPendingCloseId(undefined);
    closeStream();
    selectedIdRef.current = id;
    setSelectedId(id);
    writeStoredSelection(projectRef.current, id);
    inputBlockedRef.current = false;
    setInputBlocked(false);
    setNotice(undefined);
  };

  const removeTerminal = (id: string, result: TerminalCloseResult) => {
    const next = terminalsRef.current.filter((entry) => entry.id !== id);
    terminalsRef.current = next;
    setTerminals(next);
    if (selectedIdRef.current === id) {
      const replacement = next.find((entry) => entry.status === 'running')?.id ?? next[0]?.id;
      selectedIdRef.current = replacement;
      setSelectedId(replacement);
      if (replacement) writeStoredSelection(projectRef.current, replacement);
      else clearStoredSelection(projectRef.current);
    }
    if (result.processEnded) {
      setNotice({ kind: 'info', text: '终端会话已关闭。' });
      return;
    }
    const cleanup = result.cleanup;
    const remaining = cleanup?.remaining?.length
      ? '（残留进程 ' + cleanup.remaining.join('、') + '）'
      : '';
    setNotice({
      kind: 'warning',
      text:
        '已断开连接，但终端进程未结束' +
        (cleanup?.message ? '：' + cleanup.message : '') +
        remaining +
        '。请稍后重试关闭或检查进程。',
    });
  };

  const closeSession = async (id: string) => {
    if (closingRef.current || !id) return;
    const project = projectRef.current;
    closingRef.current = true;
    setClosingId(id);
    setPendingCloseId(undefined);
    try {
      const result = await workspaceApi.terminalClose(project, id);
      if (!mountedRef.current || projectRef.current !== project) return;
      removeTerminal(id, result);
      if (result.processEnded) {
        const next = terminalsRef.current;
        if (!next.length) autoCreatedRef.current = true;
      }
    } catch (error) {
      if (!mountedRef.current || projectRef.current !== project) return;
      const failure = error as RequestError;
      if (failure?.status === 404) {
        // 已关闭或已不存在：按已关闭处理并刷新列表。
        const next = terminalsRef.current.filter((entry) => entry.id !== id);
        terminalsRef.current = next;
        setTerminals(next);
        if (selectedIdRef.current === id) {
          const replacement = next.find((entry) => entry.status === 'running')?.id ?? next[0]?.id;
          selectedIdRef.current = replacement;
          setSelectedId(replacement);
        }
        setNotice({ kind: 'info', text: '终端会话已关闭。' });
        void refreshListRef.current();
      } else if (failure?.code === 'NETWORK_UNAVAILABLE' || failure?.code === undefined) {
        setNotice({
          kind: 'warning',
          text: '关闭结果未确认，请刷新终端列表核对会话状态（未自动重发关闭请求）。',
        });
      } else {
        setNotice({
          kind: 'error',
          text: '关闭终端失败：' + describeError(error, '请稍后重试。'),
        });
      }
    } finally {
      closingRef.current = false;
      if (mountedRef.current) setClosingId(undefined);
    }
  };

  const requestCloseSession = (id: string | undefined) => {
    if (!id || closingRef.current) return;
    const summary = terminalsRef.current.find((entry) => entry.id === id);
    if (!summary) return;
    if (summary.status === 'running') {
      setPendingCloseId(id);
      return;
    }
    void closeSession(id);
  };

  openStreamRef.current = openStream;
  refreshListRef.current = refreshList;
  createSessionRef.current = createSession;
  maybeAutoCreateRef.current = maybeAutoCreate;
  queueInputRef.current = queueInput;
  scheduleResizeRef.current = scheduleResize;

  // 工程切换：清空旧展示与旧流，再读取当前工程会话。
  useEffect(() => {
    mountedRef.current = true;
    listGenerationRef.current += 1;
    autoCreatedRef.current = false;
    listLoadedRef.current = false;
    loadingRef.current = true;
    terminalsRef.current = [];
    selectedIdRef.current = undefined;
    setTerminals([]);
    setSelectedId(undefined);
    setLoading(true);
    setCreating(false);
    setClosingId(undefined);
    setPendingCloseId(undefined);
    setListError(undefined);
    setNotice(undefined);
    setInputBlocked(false);
    inputBlockedRef.current = false;
    closeTerminalResources();
    void refreshList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // 首次可见（或从隐藏恢复）时自动创建会话；隐藏或未激活时不启动进程。
  useEffect(() => {
    if (active) maybeAutoCreateRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, loading, terminals.length, projectId]);

  useEffect(() => {
    const element = rootRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      maybeAutoCreateRef.current();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 选中会话：建立独立 xterm 实例与事件流，并监听尺寸变化同步窗口行列。
  useEffect(() => {
    closeTerminalResources();
    setInputBlocked(false);
    inputBlockedRef.current = false;
    setPendingCloseId(undefined);
    const id = selectedId;
    const summary = id ? terminalsRef.current.find((entry) => entry.id === id) : undefined;
    const host = hostRef.current;
    if (!id || !summary || !host) {
      phaseRef.current = 'idle';
      setPhase('idle');
      return;
    }

    const term = new Terminal({
      cursorBlink: true,
      convertEol: false,
      scrollback: 5000,
      fontSize: 13,
      lineHeight: 1.2,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      disableStdin: true,
      theme: {
        background: '#0f1419',
        foreground: '#e5e7eb',
        cursor: '#e5e7eb',
        selectionBackground: 'rgba(110, 168, 254, 0.35)',
        black: '#1f2933',
        red: '#f87171',
        green: '#86efac',
        yellow: '#fbbf24',
        blue: '#93c5fd',
        magenta: '#c4b5fd',
        cyan: '#67e8f9',
        white: '#e5e7eb',
        brightBlack: '#64748b',
        brightRed: '#fca5a5',
        brightGreen: '#bbf7d0',
        brightYellow: '#fde68a',
        brightBlue: '#bfdbfe',
        brightMagenta: '#ddd6fe',
        brightCyan: '#a5f3fc',
        brightWhite: '#ffffff',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    host.replaceChildren();
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    exitedRef.current = false;

    const dataDisposable = term.onData((data) => queueInputRef.current(data));
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      scheduleResizeRef.current(cols, rows);
    });

    const fitNow = () => {
      const element = hostRef.current;
      if (!element || element.offsetWidth <= 0 || element.offsetHeight <= 0) return;
      try {
        fit.fit();
      } catch {
        // 容器暂不可测量时等待下次 resize。
      }
    };
    const onResize = () => fitNow();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => fitNow());
      observer.observe(host);
      resizeObserverRef.current = observer;
    } else {
      window.addEventListener('resize', onResize);
    }
    fitNow();
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = undefined;
      fitNow();
    });

    // 终端获得焦点时键盘事件不冒泡到画布快捷键；xterm 自身在 textarea 上处理按键与粘贴。
    const isolate = (event: Event) => {
      event.stopPropagation();
    };
    const isolatedEvents = ['keydown', 'keyup', 'keypress', 'paste', 'cut', 'copy'] as const;
    for (const name of isolatedEvents) host.addEventListener(name, isolate);

    openStreamRef.current(projectId, id, 0);

    return () => {
      for (const name of isolatedEvents) host.removeEventListener(name, isolate);
      window.removeEventListener('resize', onResize);
      dataDisposable.dispose();
      resizeDisposable.dispose();
      closeTerminalResources();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, projectId]);

  // 卸载时释放 xterm 与事件流；后端会话继续运行直到显式关闭或工程关闭。
  useEffect(() => {
    return () => {
      mountedRef.current = false;
      listGenerationRef.current += 1;
      closeTerminalResources();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selected = terminals.find((entry) => entry.id === selectedId);
  const phaseText: Record<StreamPhase, string> = {
    idle: '未连接',
    connecting: '连接中…',
    online: '已连接',
    reconnecting: '连接中断，正在重连…',
    exited: '已结束',
    error: '连接异常',
  };
  const canReconnect = phase === 'reconnecting' || phase === 'error' || inputBlocked;
  const showHost = Boolean(selected);
  const showEmpty = !loading && !showHost && !creating && !selectedId;

  return (
    <section
      ref={rootRef}
      className="weave-terminal"
      aria-label="终端"
      data-phase={phase}
    >
      <style>{styles}</style>
      <div className="weave-terminal-head">
        <div className="weave-terminal-status">
          <span className="weave-terminal-dot" data-phase={phase} aria-hidden="true" />
          <span role="status" aria-live="polite">
            {selected ? phaseText[phase] : loading ? '正在读取终端会话…' : '无会话'}
          </span>
          {selected?.host === 'shell' ? (
            <span
              className="weave-terminal-degraded"
              title="当前宿主未能加载真实 PTY（node-pty），终端以持久 shell 模式运行；全屏交互程序与窗口尺寸自适应可能不完整。"
            >
              降级 shell
            </span>
          ) : null}
        </div>
        <div className="weave-terminal-actions">
          <select
            className="weave-terminal-select"
            aria-label="选择终端会话"
            value={selectedId ?? ''}
            onChange={(event) => selectSession(event.target.value)}
            disabled={terminals.length === 0}
          >
            {terminals.length === 0 ? (
              <option value="">无会话</option>
            ) : (
              terminals.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.title}
                  {entry.status === 'exited' ? '（已结束）' : ''}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            className="weave-terminal-btn"
            onClick={() => void createSession()}
            disabled={creating}
            aria-label="新建终端"
          >
            ＋ 新建
          </button>
          <button
            type="button"
            className="weave-terminal-btn"
            onClick={() => requestCloseSession(selectedId)}
            disabled={!selectedId || closingId !== undefined || pendingCloseId !== undefined}
            aria-label="关闭当前终端"
          >
            × 关闭
          </button>
          {canReconnect ? (
            <button
              type="button"
              className="weave-terminal-btn"
              onClick={reconnect}
              aria-label="重新连接终端"
            >
              重新连接
            </button>
          ) : null}
        </div>
      </div>

      {pendingCloseId ? (
        <div
          className="weave-terminal-confirm"
          role="alertdialog"
          aria-label="确认关闭终端"
        >
          <span>关闭终端会结束该会话及其正在运行的任务，是否继续？</span>
          <div className="weave-terminal-confirm-actions">
            <button
              type="button"
              className="weave-terminal-btn"
              onClick={() => void closeSession(pendingCloseId)}
              disabled={closingId === pendingCloseId}
            >
              确认关闭
            </button>
            <button
              type="button"
              className="weave-terminal-btn"
              onClick={() => setPendingCloseId(undefined)}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

      {listError ? (
        <div className="weave-terminal-banner" role="alert" data-kind="error">
          <span>{listError}</span>
          <div className="weave-terminal-banner-actions">
            <button
              type="button"
              className="weave-terminal-btn"
              onClick={() => void refreshList()}
            >
              重试
            </button>
          </div>
        </div>
      ) : null}

      {notice ? (
        <div className="weave-terminal-banner" role="alert" data-kind={notice.kind}>
          <span>{notice.text}</span>
          <div className="weave-terminal-banner-actions">
            {inputBlocked ? (
              <button
                type="button"
                className="weave-terminal-btn"
                onClick={reconnect}
              >
                重新连接
              </button>
            ) : null}
            <button
              type="button"
              className="weave-terminal-btn"
              onClick={() => setNotice(undefined)}
              aria-label="关闭提示"
            >
              知道了
            </button>
          </div>
        </div>
      ) : null}

      <div className="weave-terminal-body">
        {loading && !terminals.length ? (
          <p className="weave-terminal-loading" role="status">
            正在读取终端会话…
          </p>
        ) : null}
        {showEmpty ? (
          <div className="weave-terminal-empty">
            <span>{listError ? '无法读取终端会话。' : '当前工程还没有终端会话。'}</span>
            <button
              type="button"
              className="weave-terminal-btn"
              onClick={() => void createSession()}
              disabled={creating}
            >
              新建终端
            </button>
          </div>
        ) : null}
        {creating && !selected ? (
          <p className="weave-terminal-loading" role="status">
            正在启动终端…
          </p>
        ) : null}
        <div
          ref={hostRef}
          className={'weave-terminal-host' + (showHost ? '' : ' is-empty')}
          aria-label="终端输出"
        />
      </div>
    </section>
  );
}
