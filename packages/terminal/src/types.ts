/** 终端会话的公开摘要。不包含输入/输出正文、进程环境或宿主凭证。 */
export type TerminalStatus = 'running' | 'exited';

export type TerminalExit = {
  code: number;
  signal?: number;
  at: number;
};

export type TerminalHostKind = 'pty' | 'shell';

export type TerminalSummary = {
  id: string;
  projectId: string;
  title: string;
  shell: string;
  status: TerminalStatus;
  cols: number;
  rows: number;
  createdAt: number;
  /** `pty` 为真实伪终端；`shell` 为宿主未提供 PTY 时的降级 shell。 */
  host: TerminalHostKind;
  exit?: TerminalExit;
};

/** 输出与退出事件按会话内序号严格递增，供断线补读和去重。 */
export type TerminalOutputEvent = { seq: number; type: 'output'; data: string };
export type TerminalExitEvent = { seq: number; type: 'exit'; code: number; signal?: number };
export type TerminalEvent = TerminalOutputEvent | TerminalExitEvent;

/** 游标早于保留缓冲或越过已产生事件时，先报告缺口再继续/结束。 */
export type TerminalGap = {
  type: 'gap';
  reason: 'truncated' | 'ahead';
  requested: number;
  from: number;
  to: number;
};

/** 会话被显式关闭或工程关闭时的终止通知；不带序号，不进入回滚区。 */
export type TerminalClosedEvent = {
  type: 'closed';
  id: string;
  processEnded: boolean;
};

export type TerminalStreamEvent = TerminalEvent | TerminalGap | TerminalClosedEvent;

export type TerminalInputRequest = { data: string; seq?: number };
export type TerminalInputResult = {
  id: string;
  accepted: true;
  seq?: number;
  duplicate?: true;
};

export type TerminalResizeResult = { id: string; cols: number; rows: number };

export type TerminalCleanupFailure = {
  code: string;
  message: string;
  remaining: number[];
};

export type TerminalCloseResult = {
  id: string;
  closed: true;
  processEnded: boolean;
  cleanup?: TerminalCleanupFailure;
};

export type TerminalProjectCloseResult = {
  projectId: string;
  closed: string[];
  failed: { id: string; code: string; message: string }[];
};

export type TerminalShutdownResult = {
  closed: string[];
  failed: { id: string; code: string; message: string }[];
};
