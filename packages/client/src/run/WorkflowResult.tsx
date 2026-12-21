import { useRef, useState, type ReactNode } from 'react';
import { toText } from '../api/index';
import CopyButton from '../primitives/CopyButton';
import Icon from '../primitives/Icon';
import MarkdownText from '../primitives/MarkdownText';
import { useModalDialog } from '../projects/useModalDialog';

function Reader({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel, requestClose } = useModalDialog({ dialog, onClose });
  return (
    <dialog ref={dialog} className="workflow-reader" aria-label="工作流结果" onCancel={onCancel}>
      <header>
        <h2 tabIndex={-1}>工作流结果</h2>
        <button type="button" onClick={requestClose} aria-label="关闭阅读窗口"><Icon name="x-lg" size={16} /></button>
      </header>
      {children}
    </dialog>
  );
}

export default function WorkflowResult({ result, labels, inputs }: {
  result: Record<string, unknown>;
  labels?: Record<string, string>;
  inputs: unknown;
}) {
  const [selected, select] = useState<string>();
  const [raw, setRaw] = useState(false);
  const [expanded, expand] = useState(false);
  const ports = new Map<string, string>();
  for (const [id, label] of Object.entries(labels ?? {})) ports.set(id, label);
  if (Array.isArray(inputs)) {
    for (const port of inputs) if (!ports.get(port.id)) ports.set(port.id, port.label);
  }
  const keys = [...new Set([...ports.keys(), ...Object.keys(result)])].filter(id => Object.hasOwn(result, id));
  const current = selected !== undefined && keys.includes(selected) ? selected : keys[0];
  const value = raw ? result : result[current];
  const text = toText(value);
  const content = (inReader: boolean) => (
    <div className="workflow-result">
      <div className="workflow-result-options" role="group" aria-label="选择输出端口或原始数据">
        {keys.map(id => (
          <button type="button" key={id} title={id} aria-pressed={!raw && current === id}
            onClick={() => { select(id); setRaw(false); }}>
            {ports.get(id) || id}
          </button>
        ))}
        <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>原始 JSON</button>
      </div>
      <div className="workflow-result-actions">
        <CopyButton key={raw ? 'json' : 'port:' + current} label={raw ? '复制 JSON' : '复制原文'} value={text} />
        {!inReader && <button type="button" onClick={() => expand(true)}>
          <Icon name="arrows-fullscreen" size={13} /> 放大阅读
        </button>}
      </div>
      <div className="workflow-result-body" key={raw ? 'json' : 'port:' + current}>
        {typeof value === 'string'
          ? <MarkdownText text={value} />
          : <pre>{text}</pre>}
      </div>
    </div>
  );
  return <>
    {content(false)}
    {expanded && <Reader onClose={() => expand(false)}>{content(true)}</Reader>}
  </>;
}
