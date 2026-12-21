import { useState } from 'react';
import CopyButton from '../primitives/CopyButton';
import MarkdownText from '../primitives/MarkdownText';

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

export default function WorkflowResult({ result, labels, ports: configuredPorts }: {
  result: Record<string, unknown>;
  labels?: Record<string, string>;
  ports: unknown;
}) {
  const [selected, select] = useState<string>();
  const ports = new Map<string, string>();
  for (const [id, label] of Object.entries(labels ?? {})) ports.set(id, label);
  if (Array.isArray(configuredPorts)) {
    for (const port of configuredPorts) if (!ports.get(port.id)) ports.set(port.id, port.label);
  }
  const keys = [...new Set([...ports.keys(), ...Object.keys(result)])].filter(id => Object.hasOwn(result, id));
  const current = selected !== undefined && keys.includes(selected) ? selected : keys[0];
  const value = result[current];
  const text = portText(value);
  return (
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
      </div>
      <div className="workflow-result-body" key={current}>
        {typeof value === 'string'
          ? <MarkdownText text={value} />
          : <pre>{text}</pre>}
      </div>
    </div>
  );
}
