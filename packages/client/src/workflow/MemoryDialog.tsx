import { useRef, useState, type FormEvent } from 'react';
import { memoryConfig, type MemoryConfig } from '@weave/workflow/graph';
import type { MemoryPoolView } from '@weave/contracts';
import Icon from '../primitives/Icon';
import { useModalDialog } from '../projects/useModalDialog';

export default function MemoryDialog({ config, view, save, onClose }: {
  config: MemoryConfig;
  view?: MemoryPoolView;
  save?: (value: MemoryConfig) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [problem, setProblem] = useState('');
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    initialFocus: () => dialog.current?.querySelector<HTMLElement>('input, button'),
    onClose,
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    try {
      const name = String(data.get('name') ?? '');
      const description = String(data.get('description') ?? '').trim();
      const maxEntries = Number(data.get('maxEntries'));
      const maxChars = Number(data.get('maxChars'));
      save?.(memoryConfig({ name, ...(description ? { description } : {}), maxEntries, maxChars }));
      close();
    } catch (error) {
      const reason = (error as Error).message;
      setProblem(reason.startsWith('DUPLICATE_MEMORY_NAME') ? '同一 Agent 连接的记忆池不能同名。' : '请填写池名和有效的正整数容量。');
    }
  }
  return (
    <dialog ref={dialog} onCancel={onCancel} className="proj-dialog proj-small-dialog" aria-label={save ? '设置记忆池' : config.name}>
      <form className="proj-dialog-layout" onSubmit={submit}>
        <header className="proj-dialog-head">
          <h2>{save ? '设置记忆池' : config.name}</h2>
        </header>
        <div className="proj-dialog-body stack">
          {save ? (
            <>
              <label>名称<input name="name" defaultValue={config.name} required /></label>
              <label>用途<textarea name="description" defaultValue={config.description} /></label>
              <label>条数上限<input name="maxEntries" type="number" min="1" step="1" defaultValue={config.maxEntries} required /></label>
              <label>字符上限<input name="maxChars" type="number" min="1" step="1" defaultValue={config.maxChars} required /></label>
              {problem && <p role="alert">{problem}</p>}
            </>
          ) : (
            <MemoryContents view={view} />
          )}
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" className="proj-btn" onClick={requestClose}>{save ? '取消' : '关闭'}</button>
          {save && <button type="submit" className="proj-btn primary">保存</button>}
        </footer>
      </form>
    </dialog>
  );
}

function Usage({ label, value, max }: { label: string; value: number; max: number }) {
  return (
    <div className="memory-usage">
      <span>{label}</span>
      <span><strong>{value}</strong> / {max}</span>
      <progress aria-label={label} value={value} max={max} className={value >= max * 0.8 ? 'near-limit' : undefined} />
    </div>
  );
}

export function MemoryContents({ view }: { view?: MemoryPoolView }) {
  if (!view) return <p className="memory-empty">该运行快照未记录此记忆池。</p>;
  const capacity = Math.max(view.count / view.maxEntries, view.chars / view.maxChars);
  return (
    <div className="memory-contents">
      {view.description && <p>{view.description}</p>}
      <div className="memory-meters">
        <Usage label="条数" value={view.count} max={view.maxEntries} />
        <Usage label="字符数" value={view.chars} max={view.maxChars} />
      </div>
      {capacity >= 0.8 && <small>超过容量时，将从最早写入的记忆开始逐条淘汰。</small>}
      {view.entries.length ? [...view.entries].reverse().map((entry, index) => (
        <details className="memory-entry" key={entry.id} open={index === 0}>
          <summary>
            <span className="memory-writer"><Icon name="person" size={15} />{entry.writer.name}</span>
            <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString('zh-CN', { hour12: false })}</time>
            <Icon name="chevron-right" size={12} />
          </summary>
          <div className="memory-text">{entry.text}</div>
        </details>
      )) : <p className="memory-empty"><Icon name="collection" size={22} />本次运行暂无记忆</p>}
    </div>
  );
}
