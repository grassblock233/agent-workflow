import { useState, type FormEvent } from 'react';
import type { Operation, Values } from '@weave/contracts';
import { request, toText } from '../api/index';
import { Delivery } from '../delivery/Delivery';
import { simpleError } from '../projects/logic';
import { runResultOutputs } from './runLogic';
import type { RunSnapshot } from './types';

function operationTitle(operation: Operation): string {
  const evidence = operation.evidence as Values | undefined;
  if (operation.kind === 'shell' && operation.intent?.background && evidence?.status === 'success')
    return '后台已启动，尚未收到退出记录';
  return operation.status === 'partial' ? '部分确认，仍需核对' : '待核对';
}

function OperationReconcile({
  runId,
  operation,
  live,
  online,
  onDone,
}: {
  runId: string;
  operation: Operation;
  live: boolean;
  online: boolean;
  onDone: () => void;
}) {
  const [remark, setRemark] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!live) return <p className="run-hint">历史运行只读，不能重新核对。</p>;
  if (!operation.canReconcile) return <p className="run-hint">该操作当前不可重新核对。</p>;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !online) return;
    setBusy(true);
    setError('');
    try {
      await request(
        'runs/' +
          encodeURIComponent(runId) +
          '/operations/' +
          encodeURIComponent(operation.id) +
          '/reconcile',
        { expectedVersion: operation.version, remark },
        'POST',
      );
      setRemark('');
      onDone();
    } catch (failure) {
      setError(simpleError(failure, '核对失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="run-reconcile stack" onSubmit={submit} noValidate>
      <label className="run-field">
        <span className="run-field-label">
          补充说明 <small>选填</small>
        </span>
        <textarea
          aria-label="补充说明"
          maxLength={4096}
          value={remark}
          disabled={busy}
          onChange={(event) => {
            setRemark(event.target.value);
            if (error) setError('');
          }}
        />
      </label>
      <small>仅检查已有结果。说明会保存在记录中，无法核实时仍保留待核对状态。</small>
      {error && (
        <p className="proj-alert" role="alert">
          {error}
        </p>
      )}
      <div className="run-save-actions">
        <button type="submit" className="proj-btn" disabled={!online || busy}>
          {busy ? '正在核对…' : '重新核对'}
        </button>
      </div>
    </form>
  );
}

export default function RunDelivery({
  runId,
  view,
  live,
  online,
  snapshot = false,
  deliveryRevision,
  refresh,
  onOpenRun,
  inspect,
}: {
  runId: string;
  view: RunSnapshot;
  /** 本机活动运行的实时订阅是否在线；已结束的本地记录为 false。 */
  live: boolean;
  online: boolean;
  /** 只读历史快照不提供写入、应用、导出与核对控件。 */
  snapshot?: boolean;
  deliveryRevision: number;
  refresh: () => void;
  onOpenRun?: (runId: string) => void;
  inspect: (evidence: string) => void;
}) {
  const results = runResultOutputs(view.graph);
  const hasRootOutput = view.output !== undefined && Object.keys(view.output).length > 0;
  const showResults = results.length > 0 && !hasRootOutput;
  const unresolved = view.operations.filter(
    (operation) => operation.status === 'unknown' || operation.status === 'partial',
  );
  // Only read-only history snapshots hide write/apply/retry/reconcile controls. A local ended
  // run keeps its post-run delivery controls; it just has no live SSE subscription.
  const readOnly = snapshot === true || view.live === false;
  const connected = !readOnly && (live ? online : true);
  const hasStructured =
    hasRootOutput ||
    view.delivery != null ||
    view.specifications.length > 0 ||
    view.artifacts.length > 0 ||
    unresolved.length > 0 ||
    (view.cleanup?.length ?? 0) > 0;

  return (
    <div className="run-panel">
      <div className="run-panel-inner stack run-delivery">
        {showResults && (
          <section className="run-result-overview" aria-label="运行结果">
            <h3>运行结果</h3>
            <div className="run-results">
              {results.map((row, index) => (
                <article key={index}>
                  <h4>{row.label}</h4>
                  <pre>{row.text}</pre>
                </article>
              ))}
            </div>
          </section>
        )}
        {hasStructured && (
          <Delivery
            v={view}
            online={connected}
            canExport={connected}
            readOnly={readOnly}
            refresh={refresh}
            inspect={inspect}
            revision={deliveryRevision}
            openRun={onOpenRun}
          />
        )}
        {!!view.cleanup?.length && (
          <p role="alert" className="proj-alert">
            尚未完成清理 · {view.cleanup.join('、')}
          </p>
        )}
        {unresolved.length > 0 && (
          <section className="run-operations" aria-label="待核对的外部操作">
            <h3>待核对的外部操作（{unresolved.length}）</h3>
            {unresolved.map((operation) => (
              <article key={operation.id} className="run-operation">
                <h4>{operationTitle(operation)}</h4>
                <pre>{toText(operation)}</pre>
                <OperationReconcile
                  runId={runId}
                  operation={operation}
                  live={!readOnly}
                  online={connected}
                  onDone={refresh}
                />
              </article>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
