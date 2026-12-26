import type { Operation, Values } from '@weave/contracts';
import { fail } from '@weave/tool';

export const legacyFailure = '已确认进程未启动或已结束，按工具失败继续';
export const actions = { recheck: '重新核对', skip: '跳过', retry: '让 Agent 重试', abort: '终止' };
export type Action = keyof typeof actions;

export function missingShellExit(op: Operation) {
  return op.kind === 'shell' && op.intent.background === false && op.status === 'unknown' && !op.exit;
}

export function choices(op: Operation): Action[] {
  if (missingShellExit(op)) return ['recheck', 'skip', 'retry', 'abort'];
  if (op.kind === 'mcp' && op.status === 'unknown') return ['recheck', 'skip', 'abort'];
  return ['recheck', 'abort'];
}

export function observation(op: Operation, files?: string[]) {
  if (op.kind === 'mcp')
    return '远端回执缺失，当前无查询接口。操作可能已生效，跳过只放弃等待。同一目标的该工具无法安全重试。';
  if (op.kind === 'files') {
    const rows = files?.map((state, i) => '第' + (i + 1) + '项 ' + ({
      copied: '已复制到目标，源文件仍在', changed: '与预期结果一致', absent: '与操作前一致',
    }[state] ?? '路径或摘要不匹配'));
    return (rows?.join('，') || '缺少可核验的文件摘要') + '。请核实源文件和目标文件，冲突消除前保留路径锁，不能跳过或重试。';
  }
  if (op.kind === 'stop')
    return '缺少原后台进程的可信退出记录。清理未确认，不能跳过或凭旧 PID 再次停止。';
  if (missingShellExit(op))
    return '未收到退出记录。选择跳过或让 Agent 重试，即确认进程未启动或已结束。实际影响仍未知。';
  return (op.exit ? '已有记录，但无法确认同一进程退出。' : '后台进程可能仍在运行。') +
    '取得匹配的退出凭证前，不能跳过或重复启动。';
}

export function summary(op: Operation) {
  const { command, process_id, publicName, tool, paths } = op.intent;
  if (op.kind === 'mcp') return 'MCP · ' + (publicName ?? tool ?? '远端调用');
  if (op.kind === 'files') return '文件操作 · ' + (Array.isArray(paths) ? paths.join(' → ') : '');
  if (op.kind === 'stop') return '停止进程 · ' + process_id;
  return (op.intent.background ? '后台 Shell' : '前台 Shell') + ' · ' + String(command ?? process_id);
}

export function manualResult(op: Operation, action: 'skip' | 'retry', note?: string) {
  return fail(action === 'skip' ? 'OPERATION_SKIPPED' : 'AGENT_RETRY_REQUESTED', {
    action, effect: 'unknown', failure: op.failure, process_id: op.intent.process_id,
    observation: op.decisions?.at(-1)?.observation,
    hint: action === 'skip'
      ? '用户跳过本项。可能已生效，不再尝试该项，继续其他工作。报告列为未验证，不能据此通过强制验收。'
      : '用户要求先检查上次操作的影响。目标已达成则停止，否则按需提出新调用，重新接受授权检查。',
    note,
  });
}

export function conflict(operations: Operation[], intent: Values) {
  for (const op of operations) {
    const prior = op.intent;
    if (op.kind !== intent.kind) continue;
    if (op.kind === 'mcp' && op.status === 'unknown' && prior.tool === intent.tool &&
        (prior.targetDigest === intent.targetDigest || prior.connectionId === intent.connectionId) &&
        (op.decisions?.at(-1)?.action === 'skip' || prior.argumentDigest === intent.argumentDigest))
      return fail('MCP_EFFECT_UNKNOWN', '前次调用可能已生效，禁止重复提交。');
    if (op.kind === 'shell' && prior.cwd === intent.cwd && prior.command === intent.command) {
      if (op.decisions?.at(-1)?.action === 'skip' && op.decisions.at(-1)?.outcome === 'unknown')
        return fail('OPERATION_SKIPPED', '用户已跳过这条命令。');
      if (op.status === 'unknown' && prior.background && !op.exit?.confirmed)
        return fail('BACKGROUND_EXIT_UNKNOWN', '同一命令的后台进程可能仍存活。');
    }
  }
}
