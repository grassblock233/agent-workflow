import { useRef } from 'react';
import { useModalDialog } from '../projects/useModalDialog';
import type { DeleteImpact } from './deleteImpact';

export default function DeleteNodesDialog({ impact, onCancel, onConfirm }: {
  impact: DeleteImpact;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const modal = useModalDialog({ dialog, initialFocus: cancel, onClose: onCancel });
  const { names, links, missing } = impact;
  return (
    <dialog ref={dialog} className="proj-dialog delete-nodes" aria-labelledby="delete-nodes-title"
      aria-describedby="delete-nodes-summary" onCancel={modal.onCancel}>
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="delete-nodes-title">
            {names.length === 1 ? '删除「' + names[0] + '」？' : '删除选中的 ' + names.length + ' 个节点？'}
          </h2>
          <p id="delete-nodes-summary">将同时断开 {links.length} 条连线。删除后可用「撤销」一起恢复。</p>
        </header>
        <div className="proj-dialog-body">
          {names.length > 1 && <div>选中节点　{names.join('、')}</div>}
          {!!missing.length && (
            <section className="delete-missing">
              <h3>以下必填输入将失去连接</h3>
              <ul>{missing.map((label, i) => <li key={i}>{label}</li>)}</ul>
            </section>
          )}
          <section>
            <h3>将断开的连线</h3>
            <ul className="delete-links">
              {links.map((link, i) => (
                <li key={i}>
                  <small>{link.kind}</small>
                  <span>{link.source} → {link.target}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" ref={cancel} className="proj-btn" onClick={modal.requestClose}>取消</button>
          <button type="button" className="proj-btn danger" onClick={onConfirm}>确认删除</button>
        </footer>
      </div>
    </dialog>
  );
}
