import { useRef, useState, type ReactNode } from 'react';
import CopyButton from '../primitives/CopyButton';
import Icon from '../primitives/Icon';
import MarkdownText from '../primitives/MarkdownText';
import { useModalDialog } from '../projects/useModalDialog';

function portText(value: unknown): string {
  if (value == null) return '（空）';
  if (typeof value !== 'object') return String(value);
  const entries = Object.entries(value);
  if (!entries.length) return Array.isArray(value) ? '（空列表）' : '（空对象）';
  return entries.map(([key, item], index) => {
    const label = Array.isArray(value) ? index + 1 : key;
    const text = portText(item);
    return item && typeof item === 'object'
      ? label + '：\n  ' + text.replaceAll('\n', '\n  ')
      : label + '：' + text;
  }).join('\n');
}

function Reader({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel, requestClose } = useModalDialog({ dialog, onClose });
  return (
    <dialog ref={dialog} className="workflow-reader" aria-label={title} onCancel={onCancel}>
      <header>
        <h2 tabIndex={-1}>{title}</h2>
        <button type="button" onClick={requestClose} aria-label="关闭阅读窗口"><Icon name="x-lg" size={16} /></button>
      </header>
      {children}
    </dialog>
  );
}

export default function WorkflowResult({ result, title, labels, ports: configuredPorts }: {
  title: string;
  result: Record<string, unknown>;
  labels?: Record<string, string>;
  ports: unknown;
}) {
  const [selected, select] = useState<string>();
  const [expanded, expand] = useState(false);
  const ports = new Map<string, string>();
  for (const [id, label] of Object.entries(labels ?? {})) ports.set(id, label);
  if (Array.isArray(configuredPorts)) {
    for (const port of configuredPorts) if (!ports.get(port.id)) ports.set(port.id, port.label);
  }
  const keys = [...new Set([...ports.keys(), ...Object.keys(result)])].filter(id => Object.hasOwn(result, id));
  const current = selected !== undefined && keys.includes(selected) ? selected : keys[0];
  const value = result[current];
  const text = portText(value);
  const content = (inReader: boolean) => (
    <div className="workflow-result">
      {keys.length > 1 && (
        <div className="workflow-result-options" role="group" aria-label="选择输出端口">
          {keys.map(id => (
            <button type="button" key={id} title={id} aria-pressed={current === id}
              onClick={() => select(id)}>
              {ports.get(id) || id}
            </button>
          ))}
        </div>
      )}
      <div className="workflow-result-actions">
        <CopyButton key={current} label="复制原文" value={text} />
        {!inReader && <button type="button" onClick={() => expand(true)}>
          <Icon name="arrows-fullscreen" size={13} /> 放大阅读
        </button>}
      </div>
      <div className="workflow-result-body" key={current}>
        {typeof value === 'string'
          ? <MarkdownText text={value} />
          : <pre>{text}</pre>}
      </div>
    </div>
  );
  return <>
    {content(false)}
    {expanded && <Reader title={title} onClose={() => expand(false)}>{content(true)}</Reader>}
  </>;
}
