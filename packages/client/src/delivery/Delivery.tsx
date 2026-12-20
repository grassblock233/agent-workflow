import CopyButton from '../primitives/CopyButton';
import { useState } from 'react';
import { ReviewedFiles } from './ReviewedFiles';
import type { Snapshot } from '@weave/contracts';
import { toText } from '../api/index';
import MarkdownText from '../primitives/MarkdownText';
export function Delivery({
  v,
  online,
  readOnly = false,
  inspect,
  revision,
}: {
  revision: number;
  inspect: (ref: string) => void;
  v: Snapshot;
  online: boolean;
  readOnly?: boolean;
}) {
  const [chosen, choose] = useState('');
  const items = v.deliveries ?? [];
  const selected = items.length === 1 ? items[0] : items.find((item) => item.deliveryId === chosen);
  return (
    <>
      {items.length > 1 && (
        <label>
          选择受审交付
          <select value={chosen} onChange={(event) => choose(event.target.value)}>
            <option value="">请选择</option>
            {items.map((item) => (
              <option key={item.deliveryId} value={item.deliveryId}>
                {item.ownerNodeId} · 第 {item.generation} 代 · {item.branch}
              </option>
            ))}
          </select>
        </label>
      )}
      {selected && (
        <article className="stack outcome">
          <h2>独立审查通过</h2>
          <code>{selected.branch}</code>
          <div className="row">
            <code>{selected.sha}</code>
            <CopyButton label="复制提交" value={selected.sha} />
          </div>
          <MarkdownText text={selected.review.text} />
          {selected.review.evidence.map((e) => (
            <button key={e.ref} onClick={() => inspect(e.ref)}>
              查看证据 · {e.tool}
            </button>
          ))}
          {!readOnly && (
            <ReviewedFiles
              key={selected.deliveryId}
              id={v.id}
              deliveryId={selected.deliveryId}
              sha={selected.sha}
              online={online}
              revision={revision}
            />
          )}
        </article>
      )}
      {v.output?.text != null && <MarkdownText text={String(v.output.text)} />}
      {!v.output && <p>{v.reason ?? '尚未产生运行结果。'}</p>}
      {v.output && (
        <details open={!items.length}>
          <summary>完整运行结果</summary>
          <pre>{toText(v.output)}</pre>
        </details>
      )}
    </>
  );
}
