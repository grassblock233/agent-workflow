import { useRef } from 'react';
import type { projects } from '../api/projects';
import { useModalDialog } from './useModalDialog';

const reasons: Record<string, string> = {
  INCOMPLETE_BRANCH: '另一个分支尚未结束，归档中缺少继续该分支的上下文。',
  RUN_ALREADY_ACTIVE: '此工作流已有运行，请先处理已有运行。',
  MISSING_HANDOFF: '缺少开发团队的交接记录，无法从评审继续。',
  WORKSPACE_REVOKED: '请检查工作区目录和访问授权。',
  PROJECT_RECOVERY_PENDING: '请先恢复工程并取得运行租约。',
  RECONCILIATION_REQUIRED: '请先在操作记录中核对外部操作。',
  MULTIPLE_FAILURES: '存在多个未处理的失败，暂不支持一起重试。',
  INCOMPATIBLE_CHECKPOINT: '请使用兼容的程序版本并检查执行环境。',
  NODE_NOT_RETRYABLE: '该实例缺少安全重试条件。',
  INVALID_STATE: '运行状态已变化，请重新检查。',
  SKILL_DISABLED: '请先恢复所需技能的授权。',
};

type Props = {
  preview: Awaited<ReturnType<typeof projects.runRecovery>>;
  busy: boolean;
  onClose(): void;
  onRetry(id: string): void;
};

export default function RetryDialog({ preview, busy, onClose, onRetry }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel, requestClose } = useModalDialog({ dialog, onClose, beforeDismiss: () => !busy });
  const target = preview.failures.find(f => f.actions.includes('retry-node'));
  return (
    <dialog ref={dialog} className="proj-dialog proj-small-dialog" aria-labelledby="retry-title" onCancel={onCancel}>
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="retry-title" tabIndex={-1}>{target ? '执行失败，可重试' : '需要核对'}</h2>
          <p>{preview.failures.some(f => f.failureId.startsWith('archive/'))
            ? '原记录保持不变。新运行从失败节点开头执行，可能重复该节点的工具调用。'
            : '保留已完成的步骤和原输入，继续执行后续节点。'}</p>
        </header>
        <div className="proj-dialog-body">
          {!preview.failures.some(f => f.status === 'pending') && <p>没有找到可恢复的失败实例，请检查运行记录及轮次。</p>}
          {preview.failures.map(f => {
            const a = preview.attempts.find(item => item.id === f.attemptId);
            return <section key={f.failureId}>
              <strong>{f.path ?? f.nodeId} · 第 {f.round} 轮{a && <> · 第 {a.number} 次尝试</>}</strong>
              <p>{f.phase === 'publish' ? '输出校验失败' : '执行异常'} · {f.code}{a && <> · {a.executorVersion}</>}</p>
              <p>{new Date(f.occurredAt).toLocaleString()}</p>
              {f.status === 'pending' && f.blockers.map(code =>
                <p key={code} className="proj-alert">{reasons[code] ?? code}</p>)}
            </section>;
          })}
          <p>执行目录 {preview.directory}</p>
          <p>保留已完成节点 {preview.committed.join('、') || '无'}</p>
          {!!preview.unresolvedOperations.length && <p>待核对操作 {preview.unresolvedOperations.join('、')}</p>}
          {target && <p>使用原输入和原图重新执行 {target.nodeId}。成功后按依赖继续，后续步骤可能产生费用。</p>}
          {preview.manualHold && <p>已手动暂停。确认只登记重试，点击「继续」后才会执行。</p>}
        </div>
        <footer className="proj-dialog-foot">
          <button className="proj-btn" disabled={busy} onClick={requestClose}>关闭</button>
          {target && <button className="proj-btn primary" disabled={busy}
            onClick={() => onRetry(target.failureId)}>{preview.manualHold ? '登记重试' : '确认重试'}</button>}
        </footer>
      </div>
    </dialog>
  );
}
