import { useEffect, useRef, useState } from 'react';
import type { Interaction, ShellApprovalDetails, ShellDecision } from '@weave/contracts';
import { request } from '../api/index';

export function ShellApproval({
  item,
  queued,
  online,
  forbidden,
  automatic,
  dismiss,
  refresh,
}: {
  item: Interaction;
  queued: number;
  online: boolean;
  forbidden: boolean;
  automatic: boolean;
  dismiss: () => void;
  refresh: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const sending = useRef(false);
  const [busy, pending] = useState(false);
  const [allowRun, setAllowRun] = useState(false);
  const [error, problem] = useState('');
  const details = item.details as ShellApprovalDetails;
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function answer(decision: ShellDecision) {
    if (sending.current || !online) return;
    sending.current = true;
    pending(true);
    problem('');
    try {
      await request('interactions/' + item.id + '/answer', { decision, expectedVersion: item.revision });
      refresh();
    } catch (error) {
      problem((error as Error).message);
      pending(false);
      sending.current = false;
      refresh();
    }
  }

  return (
    <dialog
      className="proj-dialog shell-approval"
      aria-labelledby="shell-approval-title"
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <div className="approval-heading">
            <h2 id="shell-approval-title">需要执行终端命令</h2>
            <small>{[details.role, details.node, queued + ' 条待审批'].filter(Boolean).join(' · ')}</small>
          </div>
          <button type="button" className="proj-btn quiet" autoFocus onClick={dismiss}>
            暂时收起
          </button>
        </header>
        <div className="proj-dialog-body">
          <pre>{details.command}</pre>
          <dl>
            <dt>工作目录</dt>
            <dd>{details.cwd}</dd>
            <dt>执行方式</dt>
            <dd>
              {details.interpreter} · {details.background ? '后台' : '前台'}运行
            </dd>
            {details.background && (
              <>
                <dt>超时时间</dt>
                <dd>后台运行，无自动超时</dd>
              </>
            )}
            {!details.background && details.timeout != null && (
              <>
                <dt>超时时间</dt>
                <dd>{details.timeout / 1000} 秒</dd>
              </>
            )}
          </dl>
          <p>Shell 在本机执行。免审批模式无系统级隔离。</p>
          {!online && <p role="status">正在重新连接，恢复后可继续审批。</p>}
          {queued > 1 && <p>队列中的其他命令仍需要逐条审批。</p>}
          {forbidden && <p className="proj-alert" role="alert">此工作区禁止执行 Shell。</p>}
          {error && <p className="proj-alert" role="alert">{error}</p>}
          {automatic ? (
            <p>后续 Shell 命令已免审批。这条命令已在队列中，仍需单独允许或拒绝。</p>
          ) : (
            <label className="choice proj-check">
              <input
                type="checkbox"
                checked={allowRun}
                disabled={busy || forbidden}
                onChange={(event) => setAllowRun(event.target.checked)}
              />
              本次运行后续 Shell 命令无需审批
            </label>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <button
            type="button"
            className="proj-btn danger"
            disabled={!online || busy}
            onClick={() => answer('reject')}
          >
            拒绝
          </button>
          <button
            type="button"
            className="proj-btn primary"
            disabled={!online || busy || forbidden}
            onClick={() => answer(!automatic && allowRun ? 'approve_run' : 'approve')}
          >
            允许执行
          </button>
        </footer>
      </div>
    </dialog>
  );
}
