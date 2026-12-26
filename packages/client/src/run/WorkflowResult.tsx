import { useState } from 'react';
import { CopyButton } from '@/components/patterns/copy-button';
import { CodeBlock, CodeBlockContent } from '@/components/ui/code-block';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import MarkdownText from '@/lib/markdown-text';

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

function ResultBody({ value, text }: { value: unknown; text: string }) {
  return typeof value === 'string'
    ? <MarkdownText text={value} />
    : (
      <CodeBlock size="sm">
        <CodeBlockContent wrap>{text}</CodeBlockContent>
      </CodeBlock>
    );
}

export default function WorkflowResult({ result, labels, ports: configuredPorts, exit, order }: {
  exit?: boolean;
  order?: unknown;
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
  const keys = [...new Set<string>([...(Array.isArray(order) ? order : []), ...ports.keys(), ...Object.keys(result)])]
    .filter(id => Object.hasOwn(result, id));
  if (exit) return (
    <div className="workflow-result flex min-w-0 flex-col gap-3">
      {keys.map(id => {
        const value = result[id];
        const text = portText(value);
        const label = keys.length > 1 ? ports.get(id) || id : undefined;
        return (
          <section key={id} className="workflow-exit-port flex min-w-0 flex-col gap-2 border-t pt-3 first:border-t-0 first:pt-0">
            <div className="workflow-result-actions flex flex-wrap items-center justify-end gap-1.5">
              {label && <strong className="me-auto min-w-0 wrap-anywhere">{label}</strong>}
              <CopyButton label="复制原文" value={text} />
            </div>
            <div className="workflow-result-body min-w-0 text-base leading-relaxed wrap-anywhere">
              <ResultBody value={value} text={text} />
            </div>
          </section>
        );
      })}
    </div>
  );
  const current = selected !== undefined && keys.includes(selected) ? selected : keys[0];
  const value = result[current];
  const text = portText(value);
  return (
    <div className="workflow-result flex min-w-0 flex-col gap-2">
      {keys.length > 1 && (
        <ToggleGroup
          aria-label="选择输出端口"
          multiple={false}
          value={current ? [current] : []}
          onValueChange={(values) => {
            const next = values[0];
            if (typeof next === 'string' && keys.includes(next)) select(next);
          }}
          variant="outline"
          size="sm"
          className="workflow-result-options flex flex-wrap border-b pb-1.5"
        >
          {keys.map(id => (
            <ToggleGroupItem
              key={id}
              value={id}
              title={id}
              className="h-auto max-w-full min-w-0 justify-start whitespace-normal wrap-anywhere"
            >
              {ports.get(id) || id}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      <div className="workflow-result-actions flex flex-wrap items-center justify-end gap-1.5">
        <CopyButton key={current} label="复制原文" value={text} />
      </div>
      <div className="workflow-result-body min-w-0 text-base leading-relaxed wrap-anywhere" key={current}>
        <ResultBody value={value} text={text} />
      </div>
    </div>
  );
}
