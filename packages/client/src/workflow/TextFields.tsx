import Select from '../primitives/Select';
import DirectoryDialog from '../projects/DirectoryDialog';
import { useEffect, useRef, useState } from 'react';
import type { TextPort } from '@weave/workflow/graph';
import type { Catalog, Values, Workspace } from '@weave/contracts';

export function InputBody({
  label,
  value,
  description,
  patch,
}: {
  label: string;
  value: string;
  description: string;
  patch: (fields: Values) => void;
}) {
  const expanded = useRef<HTMLDialogElement>(null);
  const body = (rows: number) => (
    <textarea rows={rows} value={value} onChange={(e) => patch({ value: e.target.value })} />
  );
  return (
    <>
      <label>
        说明
        <input value={description} onChange={(e) => patch({ description: e.target.value })} />
      </label>
      <label>
        {label}
        {body(8)}
      </label>
      <button type="button" onClick={() => expanded.current?.showModal()}>
        放大编辑
      </button>
      <dialog aria-label={'放大编辑' + label} ref={expanded} style={{ width: 'min(80vw, 900px)' }}>
        <label>
          完整{label}
          {body(22)}
        </label>
        <button type="button" onClick={() => expanded.current?.close()}>
          完成
        </button>
      </dialog>
    </>
  );
}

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
        const target = list.find((q) => q.id === replacement[p.id])?.id;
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
          <fieldset className="port-editor" key={p.id}>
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
                <div className="row">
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
                </div>
                {p.default !== undefined && (
                  <label>
                    默认正文
                    <textarea value={p.default} onChange={(e) => patch({ default: e.target.value })} />
                  </label>
                )}
              </>
            )}
            {list.length > 1 && (
              <div className="row">
                <button type="button" disabled={!i} onClick={() => move(i - 1)}>
                  上移
                </button>
                <button type="button" disabled={i === list.length - 1} onClick={() => move(i + 1)}>
                  下移
                </button>
              </div>
            )}
            {remove && (
              <div className="port-removal">
                <label>
                  删除时的连线
                  <Select
                    value={target ?? ''}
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
                  </Select>
                </label>
                <button type="button" onClick={() => remove(p.id, target)}>
                  删除端口
                </button>
              </div>
            )}
          </fieldset>
        );
      })}
      <button
        type="button"
        onClick={() => {
          let i = list.length + 1;
          while (list.some((p) => p.label.trim() === '正文 ' + i)) i++;
          change([...list, { id: 'p-' + crypto.randomUUID(), label: '正文 ' + i }]);
        }}
      >
        添加端口
      </button>
    </fieldset>
  );
}

type ToolParameter = { type?: string; minimum?: number; maximum?: number };

export function ToolFields({
  form,
  params,
  change,
  connected,
  nodeId,
  sources,
  workspace,
}: {
  form: Values;
  params: Values;
  change: (v: Values) => void;
  connected: Record<string, boolean>;
  nodeId?: string;
  sources: Record<string, string>;
  workspace?: Workspace;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  return (
    <>
      {Object.entries((form.properties ?? {}) as Record<string, ToolParameter>).map(([key, schema]) => {
        const initialNumber = Math.min(schema.maximum ?? Infinity, Math.max(schema.minimum ?? -Infinity, 0));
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
          <fieldset key={key} data-tool-node={nodeId} data-tool-parameter={nodeId ? key : undefined}>
            <legend>
              {label} {required ? '（必填）' : ''}
            </legend>
            <label>
              参数来源
              <Select
                value={binding?.source ?? ''}
                onChange={(e) =>
                  update(
                    e.target.value,
                    schema.type === 'boolean' ? false : schema.type === 'string' ? '' : initialNumber,
                  )
                }
              >
                <option value="">未设置</option>
                <option value="edge">连线</option>
                {['string', 'integer', 'number', 'boolean'].includes(schema.type ?? '') && (
                  <option value="literal">固定值</option>
                )}
              </Select>
            </label>
            {connected[key] && <small>来自 {sources[key] || key} · 更改来源需确认断开</small>}
            {key === 'path' && workspace && (
              <>
                <small style={{ overflowWrap: 'anywhere' }}>
                  授权目录 · {workspace.path}（{workspace.write === false ? '只读' : '按工具授权执行'}）
                </small>
                <small>相对路径从工程根目录解析。选择目录不会授予权限。</small>
                {binding?.source === 'literal' && (
                  <button type="button" ref={trigger} onClick={() => setPicking(true)}>
                    选择路径
                  </button>
                )}
                {picking && (
                  <DirectoryDialog
                    trigger={trigger}
                    initialPath={workspace.path}
                    title="选择文件所在目录"
                    description="保留当前文件名。未填文件名时，请选定目录后补齐。"
                    onClose={() => setPicking(false)}
                    onSelect={(dir) => {
                      const root = workspace.path.replace(/[\\/]+$/, '');
                      if (dir !== root && !dir.startsWith(root + '/') && !dir.startsWith(root + '\\'))
                        throw Error('请选择工程授权目录内的文件夹。');
                      const relative = dir
                        .slice(root.length)
                        .replace(/^[\\/]+/, '')
                        .replaceAll('\\', '/');
                      const filename = String(binding?.value ?? '')
                        .split(/[\\/]/)
                        .at(-1);
                      update('literal', (relative ? relative + '/' : '') + (filename || ''));
                    }}
                  />
                )}
              </>
            )}
            {binding?.source === 'literal' && (schema.type === 'integer' || schema.type === 'number' ? (
              <NumberField
                label={label}
                value={typeof binding.value === 'number' ? binding.value : initialNumber}
                toolParameter={schema}
                onChange={(value) => update('literal', value)}
              />
            ) : (
              <label>
                {label}
                {schema.type === 'boolean' ? (
                  <input
                    type="checkbox"
                    checked={!!binding.value}
                    onChange={(e) => update('literal', e.target.checked)}
                  />
                ) : (
                  <textarea
                    value={String(binding.value ?? '')}
                    onChange={(e) => update('literal', e.target.value)}
                  />
                )}
              </label>
            ))}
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
            <Select
              value={String(config.model ?? '')}
              onChange={(e) => patch({ model: e.target.value || undefined })}
            >
              <option value="">工程默认</option>
              {!!config.model && !models.some((m) => m.id === config.model) && (
                <option value={String(config.model)}>{String(config.model)}（不可用）</option>
              )}
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.value.name}
                </option>
              ))}
            </Select>
          </label>
          <label>
            格式重试次数
            <Select
              value={Number(config.retries ?? 1)}
              onChange={(e) => patch({ retries: Number(e.target.value) })}
            >
              {[0, 1, 2, 3].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </Select>
          </label>
          <small>仅使用本次输入，无工具和历史。无法判断时请求人工裁决。</small>
        </>
      ) : (
        <>
          <label>
            判断输入
            <Select
              value={String(predicate.input)}
              onChange={(e) => patch({ predicate: { ...predicate, input: e.target.value } })}
            >
              {choices}
            </Select>
          </label>
          <label>
            比较方式
            <Select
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
            </Select>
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
        <Select
          value={String(config.passThrough ?? (inputs.length === 1 ? inputs[0].id : ''))}
          onChange={(e) => patch({ passThrough: e.target.value })}
        >
          <option value="" disabled>
            选择输入
          </option>
          {choices}
        </Select>
      </label>
    </fieldset>
  );
}

function NumberField({
  label,
  value,
  min = 1,
  toolParameter,
  onChange,
}: {
  label: string;
  value: number;
  min?: number;
  toolParameter?: ToolParameter;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const lastEmitted = useRef(value);
  const enteringField = useRef(false);

  useEffect(() => {
    if (value !== lastEmitted.current) {
      lastEmitted.current = value;
      setDraft(String(value));
    }
  }, [value]);

  function emit(next: number) {
    lastEmitted.current = next;
    onChange(next);
  }

  return (
    <label>
      {label}
      <input
        type="number"
        min={toolParameter ? toolParameter.minimum : min}
        max={toolParameter?.maximum}
        step={toolParameter?.type === 'number' ? 'any' : 1}
        value={draft}
        onMouseDown={(e) => {
          enteringField.current = document.activeElement !== e.currentTarget;
        }}
        onFocus={(e) => {
          // 数字框不支持 setSelectionRange，键盘进入也在首次定位后移动光标。
          if (!enteringField.current) {
            window.getSelection()?.modify('move', 'forward', 'lineboundary');
          }
        }}
        onClick={(e) => {
          if (enteringField.current && document.activeElement === e.currentTarget)
            window.getSelection()?.modify('move', 'forward', 'lineboundary');
          enteringField.current = false;
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          if (toolParameter && (e.target.value === '' || !e.target.validity.valid)) return;
          if (e.target.value === '') {
            emit(0);
            return;
          }
          if (Number.isFinite(e.target.valueAsNumber)) emit(e.target.valueAsNumber);
        }}
        onBlur={() => {
          enteringField.current = false;
          if (toolParameter) {
            setDraft(String(value));
          } else if (draft === '' || !Number.isFinite(Number(draft))) {
            setDraft('0');
            if (lastEmitted.current !== 0) emit(0);
          } else {
            setDraft(String(Number(draft)));
          }
        }}
      />
    </label>
  );
}

export function DiscussionFields({
  config,
  catalog,
  patch,
}: {
  config: Values;
  catalog: Catalog;
  patch: (fields: Values) => void;
}) {
  const participants = (config.participants ?? []) as string[];
  const follows = (config.participantFollowRoles ?? []) as string[];
  const models = (config.participantModels ?? {}) as Record<string, string>;
  const roles = catalog['agent-templates'];
  function selectModel(
    label: string,
    value: string | undefined,
    change: (id: string) => void,
    inline = false,
  ) {
    return (
      <label>
        {inline ? <span className="sr-only">{label}</span> : label}
        <Select value={value ?? ''} onChange={(e) => change(e.target.value)}>
          <option value="">工程默认</option>
          <option value="$role">跟随角色</option>
          {value && value !== '$role' && !catalog.models.some((m) => m.id === value) && (
            <option value={value}>{value}（不可用）</option>
          )}
          {catalog.models.map((row) => (
            <option key={row.id} value={row.id}>
              {row.value.name}
            </option>
          ))}
        </Select>
      </label>
    );
  }
  return (
    <>
      <fieldset className="discussion-grid">
        <legend>
          {config.name === 'review-panel'
            ? '审查团审查'
            : config.preset === 'requirement'
              ? '需求讨论'
              : '群聊讨论'}
        </legend>
        <label>
          主持人
          <Select value={String(config.host)} onChange={(e) => patch({ host: e.target.value })}>
            {roles.map((row) => (
              <option key={row.id} value={row.id}>
                {row.value.name}
              </option>
            ))}
          </Select>
        </label>
        {selectModel('主持模型', config.followRole ? '$role' : (config.model as string | undefined), (id) =>
          patch({
            followRole: id === '$role' || undefined,
            model: id === '$role' ? undefined : id || undefined,
          }),
        )}
      </fieldset>
      <fieldset className="discussion-grid">
        <legend>讨论限制</legend>
        {(
          [
            ['members', '成员上限', 8],
            [
              'minSpeakers',
              '每题最少发言人数',
              config.preset === 'requirement' || config.name === 'review-panel' ? 2 : 1,
            ],
            ['rounds', '每题发言上限', 12],
            ['maxTopics', '议题上限', 20],
          ] as const
        ).map(([key, label, initial]) => (
          <NumberField
            key={key}
            label={label}
            value={Number(config[key] ?? initial)}
            onChange={(value) => patch({ [key]: value })}
          />
        ))}
      </fieldset>
      <details className="discussion-roles" open>
        <summary>
          允许邀请的角色{' '}
          <span>
            已选 {roles.filter(({ id }) => participants.includes(id)).length} / {roles.length}
          </span>
        </summary>
        {roles.map(({ id, value }) => {
          const enabled = participants.includes(id);
          function model(model: string) {
            const next = { ...models };
            if (model) next[id] = model;
            else delete next[id];
            return next;
          }
          return (
            <div className="discussion-role" key={id}>
              <label className="choice">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={() =>
                    patch({
                      participants: enabled ? participants.filter((v) => v !== id) : participants.concat(id),
                      participantModels: enabled ? model('') : models,
                      participantFollowRoles: follows.filter((p) => p !== id),
                    })
                  }
                />
                <span>{value.name}</span>
              </label>
              {enabled &&
                selectModel(
                  value.name + ' 模型',
                  follows.includes(id) ? '$role' : models[id],
                  (v) =>
                    patch({
                      participantModels: model(v === '$role' ? '' : v),
                      participantFollowRoles: [
                        ...follows.filter((p) => p !== id),
                        ...(v === '$role' ? [id] : []),
                      ],
                    }),
                  true,
                )}
            </div>
          );
        })}
      </details>
    </>
  );
}

export function SupervisorFields({
  config,
  catalog,
  patch,
}: {
  config: Values;
  catalog: Catalog;
  patch: (changes: Values) => void;
}) {
  return (
    <>
      <fieldset>
        <legend>团队执行</legend>
        <label className="choice">
          <input
            type="checkbox"
            checked={config.confirm !== false}
            onChange={(e) => patch({ confirm: e.target.checked })}
          />
          逐版确认计划
        </label>
        {(
          [
            ['members', '成员上限', 6],
            ['concurrency', '并发任务上限', 4],
            ['wakes', '消息唤醒额度', 16],
          ] as const
        ).map(([key, label, value]) => (
          <NumberField
            key={key}
            label={label}
            min={key === 'wakes' ? 0 : 1}
            value={Number(config[key] ?? value)}
            onChange={(next) => patch({ [key]: next })}
          />
        ))}
      </fieldset>
      {(['participants', 'models'] as const).map((key) => {
        const selected = (config[key] as string[]) ?? (key === 'participants' ? ['executor'] : []);
        const rows = key === 'participants' ? catalog['agent-templates'] : catalog.models;
        return (
          <fieldset key={key}>
            <legend>{key === 'participants' ? '可派成员模板' : '可选成员模型'}</legend>
            {rows.map((row) => (
              <label className="choice" key={row.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(row.id)}
                  onChange={(e) =>
                    patch({
                      [key]: e.target.checked
                        ? [...selected, row.id]
                        : selected.filter((id) => id !== row.id),
                    })
                  }
                />
                {row.value.name}
              </label>
            ))}
          </fieldset>
        );
      })}
    </>
  );
}
