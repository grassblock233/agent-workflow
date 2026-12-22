import { useState } from 'react';
import { status } from '../api/index';
import MarkdownText from '../primitives/MarkdownText';
import type { RunSnapshot } from '../run/types';
import { ReviewedFiles } from './ReviewedFiles';

export default function DeliveryPanel({ run, snapshot, onApplied }: {
  run?: RunSnapshot;
  snapshot: boolean;
  onApplied: () => void;
}) {
  const [chosen, choose] = useState('');
  if (!run) return <p className="studio-bottom-note">当前工作流还没有运行记录。运行完成后可在这里查看受审文件。</p>;
  const items = (run.deliveries ?? []).filter(item =>
    item.runId === run.id && item.review.passed && item.review.candidate === item.sha);
  const selected = items.length === 1 ? items[0] : items.find(item => item.deliveryId === chosen);
  return (
    <section className="project-delivery" aria-label="项目交付">
      <div className="delivery-row">
        <strong>{run.title}</strong>
        <span>{status(run.status)}</span>
        {snapshot && <small>只读快照</small>}
        {items.length > 1 && (
          <label>选择受审交付{' '}
            <select value={selected?.deliveryId ?? ''} onChange={e => choose(e.target.value)}>
              <option value="">请选择</option>
              {items.map(item => (
                <option key={item.deliveryId} value={item.deliveryId}>
                  {item.ownerNodeId} · 第 {item.generation} 代 · {item.branch} · {item.sha.slice(0, 12)}
                </option>
              ))}
            </select>
          </label>
        )}
        {selected && <span className="delivery-verdict">独立审查通过 · {selected.sha.slice(0, 12)}</span>}
      </div>
      {!items.length && <p className="studio-bottom-note">
        当前运行暂无通过独立审查的交付文件。普通工作流结果请在出口节点的「运行」侧卡查看。
      </p>}
      {selected && <>
        <details key={selected.deliveryId}>
          <summary>审查详情</summary>
          <MarkdownText text={selected.review.text} />
        </details>
        {run.live === false ? <p>工程镜像仅保留审查记录，读取文件需要本机运行记录。</p> : (
          <ReviewedFiles key={selected.deliveryId + selected.sha} id={run.id} deliveryId={selected.deliveryId}
            sha={selected.sha} readOnly={snapshot || run.status !== 'completed'} onApplied={onApplied} />
        )}
      </>}
    </section>
  );
}
