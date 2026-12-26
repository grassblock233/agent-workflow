import { useState, type FormEvent } from 'react';
import { PlusIcon, RefreshCwIcon, TriangleAlertIcon } from 'lucide-react';
import type { Provider, ModelResource, Resource, ProviderConfiguration } from '@weave/contracts';
import { providerApi } from '../api/library';
import { describeProjectError } from '../projects/logic';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import ModelDeleteDialog from './ModelDeleteDialog';
import {
  ProviderConnectionFields,
  ProviderModelEntry,
  type ModelEffort,
  type ProviderModelDraft,
} from './ProviderEditorParts';

type Props = {
  focusKey?: boolean;
  row?: Resource<Provider>;
  models: Resource<ModelResource>[];
  onCancel: () => void;
  onSaved: () => Promise<void>;
};

function draft(row?: Resource<ModelResource>, id = ''): ProviderModelDraft {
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
      (m?.thinking == null ? 'default' : m.thinking ? 'enabled' : 'none')) as ModelEffort,
    tools: m?.tools !== false,
    jsonObject: !!m?.jsonObject,
    images: !!m?.images,
  };
}
type Draft = ProviderModelDraft;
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
      className="model-editor flex flex-col gap-3"
      onSubmit={submit}
      onChange={(e) => {
        if ((e.target as HTMLElement).closest('.model-connection')) setChoices([]);
      }}
    >
      <h4 className="font-heading text-sm font-medium">
        {row?.id === 'default' ? 'DeepSeek API' : '自定义模型 API'}
      </h4>
      <ProviderConnectionFields
        rowId={row?.id}
        id={id}
        name={name}
        protocol={protocol}
        base={base}
        keyValue={key}
        clear={clear}
        hasKey={!!hasKey}
        same={same}
        busy={busy}
        loading={loading}
        focusKey={focusKey}
        onIdChange={setId}
        onNameChange={setName}
        onProtocolChange={(next) => {
          setProtocol(next);
          setChoices([]);
        }}
        onBaseChange={setBase}
        onKeyChange={setKey}
        onClearChange={(checked) => {
          setKey('');
          setClear(checked);
          setChoices([]);
        }}
      />
      <div className="model-bar flex flex-wrap items-center justify-between gap-2">
        <strong>模型</strong>
        <div className="model-actions flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || loading || !baseURL}
            onClick={discover}
          >
            {loading ? (
              <Spinner data-icon="inline-start" aria-hidden="true" />
            ) : (
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
            )}
            {loading ? '正在获取…' : '获取可用模型'}
          </Button>
        </div>
      </div>
      {!!choices.length && (
        <div className="model-picker flex max-h-44 flex-wrap gap-2 overflow-auto">
          {choices.map((choice) => (
            <Button
              key={choice}
              type="button"
              variant="outline"
              size="sm"
              className="h-auto max-w-full py-1 text-left whitespace-normal wrap-anywhere"
              disabled={busy || items.some((m) => m.id === choice)}
              onClick={() => {
                const empty = items.find((m) => !m.id && !m.row);
                if (empty) patch(empty.uid, { id: choice });
                else setItems([...items, draft(undefined, choice)]);
              }}
            >
              {choice}
            </Button>
          ))}
        </div>
      )}
      {items.map((m, index) => (
        <ProviderModelEntry
          key={m.uid}
          model={m}
          index={index}
          busy={busy}
          onPatch={(changes) => patch(m.uid, changes)}
          onRemove={() => setItems(items.filter((item) => item !== m))}
        />
      ))}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => setItems([...items, draft()])}
        >
          <PlusIcon data-icon="inline-start" aria-hidden="true" />
          添加模型
        </Button>
      </div>
      <div className="model-footer flex flex-col gap-2">
        {problem && (
          <Alert variant="destructive" className="w-fit max-w-full">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription>{problem}</AlertDescription>
          </Alert>
        )}
        <div className="model-actions flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button type="submit" disabled={busy || loading || (!row && !items.length)}>
            {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {busy ? '保存中…' : row ? '保存' : '创建提供商'}
          </Button>
        </div>
      </div>
      {pending && (
        <ModelDeleteDialog
          title="是否移除模型？"
          confirmLabel="移除并保存"
          onClose={() => setPending(undefined)}
          onConfirm={() => save(pending)}
        >
          本次保存将移除 {removed.length} 个模型，包括「{removed.map(m => m.value.name).join('、「')}」。
          <p>使用这些模型的工程和角色需要重新选择模型。</p>
        </ModelDeleteDialog>
      )}
    </form>
  );
}
