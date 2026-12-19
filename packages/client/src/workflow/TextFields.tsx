import { useState } from 'react';
import type { TextPort } from '@weave/workflow/graph';
import type { Values } from '@weave/contracts';

export function PortFields({
  list,
  change,
  remove,
}: {
  list: TextPort[];
  change: (list: TextPort[]) => void;
  remove?: (id: string, target?: string) => void;
}) {
  const [replacement, select] = useState<Record<string, string>>({});
  return (
    <fieldset>
      <legend>文本端口</legend>
      {list.map((p, i) => {
        function patch(fields: Partial<TextPort>) {
          const next = { ...p, ...fields };
          if (next.default === undefined) delete next.default;
          change(list.map((q) => (q === p ? next : q)));
        }
        function move(to: number) {
          const next = list.slice();
          next.splice(i, 1);
          next.splice(to, 0, p);
          change(next);
        }
        return (
          <fieldset key={p.id}>
            <label>
              端口名称
              <input value={p.label} onChange={(e) => patch({ label: e.target.value })} />
            </label>
            <label>
              说明
              <input value={p.description ?? ''} onChange={(e) => patch({ description: e.target.value })} />
            </label>
            <label className="choice">
              <input
                type="checkbox"
                checked={p.required !== false}
                onChange={(e) => patch({ required: e.target.checked })}
              />
              必填
            </label>
            <label className="choice">
              <input
                type="checkbox"
                checked={p.default !== undefined}
                onChange={(e) => patch({ default: e.target.checked ? '' : undefined })}
              />
              设置默认值
            </label>
            {p.default !== undefined && (
              <label>
                默认正文
                <textarea value={p.default} onChange={(e) => patch({ default: e.target.value })} />
              </label>
            )}
            <div className="row">
              <button type="button" disabled={!i} onClick={() => move(i - 1)}>
                上移
              </button>
              <button type="button" disabled={i === list.length - 1} onClick={() => move(i + 1)}>
                下移
              </button>
            </div>
            {remove && (
              <>
                <label>
                  删除时的连线
                  <select
                    value={replacement[p.id] ?? ''}
                    onChange={(e) => select({ ...replacement, [p.id]: e.target.value })}
                  >
                    <option value="">同时断开</option>
                    {list
                      .filter((q) => q !== p)
                      .map((q) => (
                        <option key={q.id} value={q.id}>
                          改接到 {q.label}
                        </option>
                      ))}
                  </select>
                </label>
                <button type="button" onClick={() => remove(p.id, replacement[p.id] || undefined)}>
                  删除端口
                </button>
              </>
            )}
          </fieldset>
        );
      })}
      <button
        type="button"
        onClick={() =>
          change([...list, { id: 'p-' + crypto.randomUUID(), label: '正文 ' + (list.length + 1) }])
        }
      >
        添加端口
      </button>
    </fieldset>
  );
}

export function ToolFields({
  form,
  params,
  change,
  connected,
}: {
  form: Values;
  params: Values;
  change: (v: Values) => void;
  connected: Record<string, boolean>;
}) {
  return (
    <>
      {Object.entries((form.properties ?? {}) as Record<string, { type?: string }>).map(([key, schema]) => {
        const binding = params[key] as { source: string; value?: unknown } | undefined;
        const required = (form.required as string[] | undefined)?.includes(key);
        const label = ({ path: '路径', content: '正文' } as Record<string, string>)[key] ?? key;
        function update(source: string, value?: unknown) {
          const next = { ...params };
          if (!source) delete next[key];
          else next[key] = source === 'edge' ? { source } : { source, value };
          change(next);
        }
        return (
          <fieldset key={key}>
            <legend>
              {label} {required ? '（必填）' : ''}
            </legend>
            <label>
              参数来源
              <select
                value={binding?.source ?? ''}
                disabled={connected[key]}
                onChange={(e) =>
                  update(
                    e.target.value,
                    schema.type === 'boolean' ? false : schema.type === 'string' ? '' : 0,
                  )
                }
              >
                <option value="">未设置</option>
                <option value="edge">连线</option>
                {['string', 'integer', 'number', 'boolean'].includes(schema.type ?? '') && (
                  <option value="literal">固定值</option>
                )}
              </select>
            </label>
            {connected[key] && <small>断开连线后可更改来源。</small>}
            {binding?.source === 'literal' && (
              <label>
                {label}
                {schema.type === 'boolean' ? (
                  <input
                    type="checkbox"
                    checked={!!binding.value}
                    onChange={(e) => update('literal', e.target.checked)}
                  />
                ) : schema.type === 'string' ? (
                  <textarea
                    value={String(binding.value ?? '')}
                    onChange={(e) => update('literal', e.target.value)}
                  />
                ) : (
                  <input
                    type="number"
                    value={String(binding.value ?? '')}
                    onChange={(e) => update('literal', e.target.valueAsNumber)}
                  />
                )}
              </label>
            )}
          </fieldset>
        );
      })}
    </>
  );
}
