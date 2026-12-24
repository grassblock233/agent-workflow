import Select from '../primitives/Select';
import { useState, type FormEvent } from 'react';
import type { Provider, ModelResource, Resource, ProviderConfiguration } from '@weave/contracts';
import { providerApi } from '../api/library';
import Icon from '../primitives/Icon';
import { describeProjectError } from '../projects/logic';
import ModelDeleteDialog from './ModelDeleteDialog';

type Props = {
  focusKey?: boolean;
  row?: Resource<Provider>;
  models: Resource<ModelResource>[];
  onCancel: () => void;
  onSaved: () => Promise<void>;
};
const efforts = {
  default: '跟随供应商',
  none: '关闭',
  enabled: '开启（默认强度）',
  low: '低',
  high: '高',
  max: '最大',
};
const limits = {
  window: '上下文窗口',
  maxOutput: '最大输出 token 数',
  maxInput: '最大输入（可选）',
  outputCapability: '供应商输出上限（可选）',
};
function draft(row?: Resource<ModelResource>, id = '') {
  const m = row?.value;
  return {
    row,
    uid: row?.id ?? crypto.randomUUID(),
    id: m?.id ?? id,
    name: m?.name ?? '',
    expanded: false,
    window: String(m?.window ?? 128000),
    maxOutput: String(m?.maxOutput ?? 65536),
    maxInput: String(m?.maxInput ?? ''),
    outputCapability: String(m?.outputCapability ?? ''),
    effort: (m?.reasoningEffort ??
      (m?.thinking == null ? 'default' : m.thinking ? 'enabled' : 'none')) as keyof typeof efforts,
    tools: m?.tools !== false,
    jsonObject: !!m?.jsonObject,
    images: !!m?.images,
  };
}
type Draft = ReturnType<typeof draft>;
function tokens(value: string) {
  const match = /^(\d+)\s*([km]?)$/i.exec(value.trim());
  if (!match) return NaN;
  return Number(match[1]) * ({ k: 1024, m: 1048576 }[match[2]!.toLowerCase()] ?? 1);
}
function modelChange(m: Draft, providerId: string): ProviderConfiguration['models'][number] {
  const window = tokens(m.window),
    maxOutput = tokens(m.maxOutput);
  const maxInput = m.maxInput.trim() ? tokens(m.maxInput) : undefined;
  const outputCapability = m.outputCapability.trim() ? tokens(m.outputCapability) : undefined;
  const id = m.id.trim();
  if (!id) throw Error('请填写模型 ID。');
  if (
    [window, maxOutput, maxInput, outputCapability].some(
      (n) => n !== undefined && (!Number.isSafeInteger(n) || n <= 0),
    ) ||
    maxOutput >= window ||
    (outputCapability !== undefined && maxOutput > outputCapability)
  )
    throw Error(id + ' 的 token 数须为正整数，最大输出须小于上下文窗口且不超过供应商上限。');
  return {
    id: m.row?.id,
    expectedVersion: m.row?.version ?? 0,
    value: {
      id,
      name: m.name.trim() || id,
      providerId,
      window,
      maxOutput,
      maxInput,
      outputCapability,
      tools: m.tools,
      jsonObject: m.jsonObject,
      images: m.images,
      temperature: m.row?.value.temperature,
      ...(m.effort === 'enabled'
        ? { thinking: true }
        : m.effort === 'default'
          ? {}
          : { reasoningEffort: m.effort }),
    },
  };
}

export default function ProviderEditor({ row, models, onCancel, onSaved, focusKey }: Props) {
  const [original] = useState(models);
  const [items, setItems] = useState(() =>
    original.length ? original.map((m) => draft(m)) : [draft()],
  );
  const [id, setId] = useState(row?.id ?? '');
  const [name, setName] = useState(row?.value.name ?? '');
  const [base, setBase] = useState(row?.value.baseURL ?? '');
  const [protocol, setProtocol] = useState<Provider['protocol']>(row?.value.protocol ?? 'chat');
  const [key, setKey] = useState('');
  const [clear, setClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [choices, setChoices] = useState<string[]>([]);
  const [problem, setProblem] = useState('');
  const [pending, setPending] = useState<ProviderConfiguration>();
  const removed = original.filter((o) => !items.some((m) => m.row?.id === o.id));
  const baseURL = base.trim();
  function validAddress() {
    try {
      const url = new URL(baseURL);
      if (/^https?:\/\//i.test(baseURL) && url.hostname && !url.username && !url.password &&
          !url.search && !url.hash) return true;
    } catch {
      // Show the same guidance for incomplete addresses and unsupported protocols.
    }
    setProblem('请填写完整的 HTTP 或 HTTPS API 地址，例如 https://gateway.example/v1，不含账号、密码、查询参数或片段。');
    return false;
  }
  const same = row?.value.baseURL === baseURL && row.value.protocol === protocol;
  const hasKey = same && row?.value.available;
  function patch(uid: string, changes: Partial<Draft>) {
    setItems((list) => list.map((m) => (m.uid === uid ? { ...m, ...changes } : m)));
  }
  async function discover() {
    if (!validAddress()) return;
    setLoading(true);
    setProblem('');
    setChoices([]);
    try {
      const { ids } = await providerApi.discover({
        id: clear ? undefined : row?.id,
        baseURL,
        protocol,
        key: key.trim() || undefined,
      });
      setChoices(ids);
      if (!ids.length) setProblem('没有获取到模型，请手动填写模型 ID。');
    } catch {
      setProblem('获取模型失败，请检查地址和密钥，也可以手动添加模型。');
    } finally {
      setLoading(false);
    }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || loading || !validAddress()) return;
    const secret = key.trim();
    if (secret && [id, name, baseURL, protocol, ...items.flatMap(m => [m.id, m.name])].some(v => v.includes(secret))) {
      setProblem('API 密钥不能出现在提供商或模型的公开信息中，请检查 ID、名称和地址。');
      return;
    }
    setProblem('');
    let changes: ProviderConfiguration['models'];
    try {
      changes = items.filter(m => {
        if (!m.row || !same) return true;
        const initial = draft(m.row);
        return (Object.keys(initial) as (keyof Draft)[]).some(k => k !== 'expanded' && initial[k] !== m[k]);
      }).map(m => modelChange(m, id));
      if (new Set(items.map((m) => m.id.trim())).size !== items.length)
        throw Error('同一提供商下的模型 ID 不能重复。');
    } catch (err) {
      setProblem((err as Error).message);
      return;
    }
    for (const m of removed) changes.push({ id: m.id, expectedVersion: m.version, value: null });
    const config = {
      id,
      expectedVersion: row?.version ?? 0,
      value: { name: name.trim() || id, baseURL, protocol, vendor: row?.value.vendor },
      key: clear && same ? '' : key.trim() || undefined,
      models: changes,
    };
    if (removed.length) {
      setPending(config);
      return;
    }
    setBusy(true);
    try {
      await save(config);
    } catch (err) {
      setProblem(describeProjectError(err, 'library'));
    } finally {
      setBusy(false);
    }
  }
  async function save(config: ProviderConfiguration) {
    await providerApi.save(config);
    await onSaved();
  }
  return (
    <form
      className="model-editor"
      onSubmit={submit}
      onChange={(e) => {
        if ((e.target as HTMLElement).closest('.model-connection')) setChoices([]);
      }}
    >
      <strong>{row?.id === 'default' ? 'DeepSeek API' : '自定义模型 API'}</strong>
      <div className="model-pair model-connection">
        <label className="proj-field">
          Provider ID
          <input
            required
            disabled={!!row || busy}
            pattern="[a-z][a-z0-9_\-]{0,63}"
            title="小写字母开头，允许小写字母、数字、下划线和连字符"
            placeholder="acme-gateway"
            value={id}
            onChange={(e) => setId(e.target.value)}
          />
        </label>
        <label className="proj-field">
          显示名称
          <input
            placeholder="提供商名称"
            value={name}
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="proj-field">
          API 协议
          <Select
            disabled={busy || loading}
            value={protocol}
            onChange={(e) => setProtocol(e.target.value as Provider['protocol'])}
          >
            <option value="chat">OpenAI Chat Completions</option>
            <option value="responses">OpenAI Responses</option>
          </Select>
        </label>
        <label className="proj-field">
          API 地址
          <input
            type="text"
            inputMode="url"
            required
            disabled={busy || loading}
            placeholder="https://gateway.example/v1"
            value={base}
            onChange={(e) => setBase(e.target.value)}
          />
        </label>
      </div>
      <label className="proj-field model-connection">
        API 密钥
        <input
          type="password"
          autoFocus={focusKey}
          autoComplete="new-password"
          disabled={busy || loading || clear}
          placeholder={hasKey ? '留空保留已保存的密钥' : '输入 API 密钥'}
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
      </label>
      {hasKey && (
        <div className="model-flags model-connection">
          <label>
            <input
              type="checkbox"
              disabled={busy || loading}
              checked={clear}
              onChange={(e) => {
                setKey('');
                setClear(e.target.checked);
              }}
            />
            清除已保存的密钥
          </label>
        </div>
      )}
      {!same && row && <p className="proj-hint">更改地址或协议后，原连接的密钥不会自动转用。</p>}
      <div className="model-bar">
        <strong>模型</strong>
        <div className="model-actions">
          <button
            type="button"
            className="proj-btn"
            disabled={busy || loading || !baseURL}
            onClick={discover}
          >
            {loading ? '正在获取…' : '获取可用模型'}
          </button>
        </div>
      </div>
      {!!choices.length && (
        <div className="model-picker">
          {choices.map((choice) => (
            <button
              key={choice}
              type="button"
              className="proj-btn"
              disabled={busy || items.some((m) => m.id === choice)}
              onClick={() => {
                const empty = items.find((m) => !m.id && !m.row);
                if (empty) patch(empty.uid, { id: choice });
                else setItems([...items, draft(undefined, choice)]);
              }}
            >
              {choice}
            </button>
          ))}
        </div>
      )}
      {items.map((m, index) => (
        <div key={m.uid} className="model-entry">
          <div className="model-entry-head">
            <label className="proj-field">
              <input
                disabled={busy}
                aria-label="模型 ID"
                placeholder="模型 ID"
                required
                value={m.id}
                onChange={(e) => patch(m.uid, { id: e.target.value })}
              />
            </label>
            <label className="proj-field">
              <input
                disabled={busy}
                aria-label="模型显示名称"
                placeholder="显示名称"
                value={m.name}
                onChange={(e) => patch(m.uid, { name: e.target.value })}
              />
            </label>
            <button
              type="button"
              className="studio-icon-btn"
              aria-label={'模型参数 ' + (index + 1)}
              aria-expanded={m.expanded}
              onClick={() => patch(m.uid, { expanded: !m.expanded })}
            >
              <Icon name={m.expanded ? 'chevron-up' : 'chevron-down'} size={15} />
            </button>
            <button
              type="button"
              className="studio-icon-btn"
              aria-label={'移除模型 ' + (index + 1)}
              disabled={busy}
              onClick={() => setItems(items.filter((item) => item !== m))}
            >
              <Icon name="trash3" size={15} />
            </button>
          </div>
          {m.expanded && (
            <>
              <div className="model-pair">
                {(Object.keys(limits) as (keyof typeof limits)[]).map((k) => (
                  <label className="proj-field" key={k}>
                    {limits[k]}
                    <input
                      disabled={busy}
                      value={m[k]}
                      onChange={(e) => patch(m.uid, { [k]: e.target.value })}
                    />
                  </label>
                ))}
              </div>
              <div className="model-flags">
                输入类型
                <label>
                  <input type="checkbox" checked disabled />
                  文本
                </label>
                <label>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={m.images}
                    onChange={(e) => patch(m.uid, { images: e.target.checked })}
                  />
                  图片
                </label>
              </div>
              {m.images && <p className="proj-hint">记录模型支持图片。当前工作流仅发送文本。</p>}
              <label className="proj-field">
                默认思考强度
                <Select
                  disabled={busy}
                  value={m.effort}
                  onChange={(e) => patch(m.uid, { effort: e.target.value as Draft['effort'] })}
                >
                  {Object.entries(efforts).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </Select>
              </label>
              <div className="model-flags">
                <label>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={m.tools}
                    onChange={(e) => patch(m.uid, { tools: e.target.checked })}
                  />
                  原生工具
                </label>
                <label>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={m.jsonObject}
                    onChange={(e) => patch(m.uid, { jsonObject: e.target.checked })}
                  />
                  JSON 对象
                </label>
              </div>
            </>
          )}
        </div>
      ))}
      <button
        type="button"
        className="proj-btn"
        disabled={busy}
        onClick={() => setItems([...items, draft()])}
      >
        ＋ 添加模型
      </button>
      <div className="model-footer">
        {problem && <p role="alert">{problem}</p>}
        <div className="model-actions">
          <button type="button" className="proj-btn" disabled={busy} onClick={onCancel}>
            取消
          </button>
          <button className="proj-btn primary" disabled={busy || loading || (!row && !items.length)}>
            {busy ? '保存中…' : row ? '保存' : '创建提供商'}
          </button>
        </div>
      </div>
      {pending && (
        <ModelDeleteDialog
          title="是否移除模型？"
          confirmLabel="移除并保存"
          onClose={() => setPending(undefined)}
          onConfirm={() => save(pending)}
        >
          本次保存将移除 {removed.length} 个模型，包括「{removed.map(m => m.value.name).join('」、「')}」。
          <p>使用这些模型的工程和角色需要重新选择模型。</p>
        </ModelDeleteDialog>
      )}
    </form>
  );
}
