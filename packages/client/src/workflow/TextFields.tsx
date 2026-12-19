import { useState } from 'react';
import type { TextPort } from '@weave/workflow/graph';
import type { Catalog, Values } from '@weave/contracts';

export function PortFields({
  list,
  merge,
  change,
  remove,
}: {
  list: TextPort[];
  merge?: boolean;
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
            {!merge && (
              <>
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
              </>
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

export function DecisionFields({
  config,
  models,
  patch,
}: {
  config: Values;
  models: Catalog['models'];
  patch: (value: Values) => void;
}) {
  const inputs = config.inputs as TextPort[];
  const choices = inputs.map((p) => (
    <option key={p.id} value={p.id}>
      {p.label}
    </option>
  ));
  const predicate = config.predicate as Values;
  const compare = (op: string) => ['contains', 'eq', 'ne'].includes(op);
  return (
    <fieldset>
      <legend>二元判断</legend>
      {config.mode === 'judge' ? (
        <>
          <label>
            判断问题
            <textarea value={String(config.question)} onChange={(e) => patch({ question: e.target.value })} />
          </label>
          <label>
            模型
            <select
              value={String(config.model ?? '')}
              onChange={(e) => patch({ model: e.target.value || undefined })}
            >
              <option value="">默认模型</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.value.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            格式重试次数
            <select
              value={Number(config.retries ?? 1)}
              onChange={(e) => patch({ retries: Number(e.target.value) })}
            >
              {[0, 1, 2, 3].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <small>仅使用本次输入，无工具和历史。无法判断时请求人工裁决。</small>
        </>
      ) : (
        <>
          <label>
            判断输入
            <select
              value={String(predicate.input)}
              onChange={(e) => patch({ predicate: { ...predicate, input: e.target.value } })}
            >
              {choices}
            </select>
          </label>
          <label>
            比较方式
            <select
              value={String(predicate.op)}
              onChange={(e) => {
                const op = e.target.value;
                patch({
                  predicate: {
                    input: predicate.input,
                    op,
                    ...(compare(op) ? { value: predicate.value ?? '' } : {}),
                  },
                });
              }}
            >
              {Object.entries({
                exists: '已提供',
                empty: '为空',
                nonempty: '非空',
                eq: '等于',
                ne: '不等于',
                contains: '包含',
              }).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          {compare(String(predicate.op)) && (
            <label>
              比较正文
              <textarea
                value={String(predicate.value ?? '')}
                onChange={(e) => patch({ predicate: { ...predicate, value: e.target.value } })}
              />
            </label>
          )}
        </>
      )}
      <label>
        透传来源
        <select
          value={String(config.passThrough ?? (inputs.length === 1 ? inputs[0].id : ''))}
          onChange={(e) => patch({ passThrough: e.target.value })}
        >
          <option value="" disabled>
            选择输入
          </option>
          {choices}
        </select>
      </label>
    </fieldset>
  );
}
