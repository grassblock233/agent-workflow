import { useRef, useState, type FormEvent, type RefObject } from 'react';
import type { Catalog, ModelResource, Resource } from '@weave/contracts';
import { modelApi } from '../api/library';
import { describeProjectError } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  row?: Resource<ModelResource>;
  catalog: Catalog;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
};

export const effortLabels = {
  default: '跟随供应商',
  none: '关闭',
  low: '低',
  high: '高',
  max: '最大',
  enabled: '开启（默认强度）',
};
export function modelEffort(model?: ModelResource) {
  return model?.reasoningEffort ?? (model?.thinking == null ? 'default' : model.thinking ? 'enabled' : 'none');
}

const optionalNumber = (value: string) => (value.trim() === '' ? undefined : Number(value));

export default function ModelDialog({ trigger, row, catalog, onClose, onSaved }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(row?.value.name ?? '新模型');
  const [modelId, setModelId] = useState(row?.value.id ?? '');
  const [providerId, setProviderId] = useState(row?.value.providerId ?? catalog.providers[0]?.id ?? '');
  const [windowSize, setWindowSize] = useState(String(row?.value.window ?? 128000));
  const [maxOutput, setMaxOutput] = useState(String(row?.value.maxOutput ?? 65536));
  const [maxInput, setMaxInput] = useState(row?.value.maxInput != null ? String(row.value.maxInput) : '');
  const [outputCapability, setOutputCapability] = useState(
    row?.value.outputCapability != null ? String(row.value.outputCapability) : '',
  );
  const [jsonObject, setJsonObject] = useState(row?.value.jsonObject === true);
  const [effort, setEffort] = useState<keyof typeof effortLabels>(modelEffort(row?.value));
  const [tools, setTools] = useState(row?.value.tools !== false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: nameInput,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!name.trim()) {
      setProblem('请输入模型显示名称。');
      nameInput.current?.focus();
      return;
    }
    if (!modelId.trim()) {
      setProblem('请输入模型 ID（供应商识别的模型名称）。');
      return;
    }
    if (!providerId) {
      setProblem('请先选择或创建一个供应商。');
      return;
    }
    const windowValue = Number(windowSize);
    const outputValue = Number(maxOutput);
    const inputValue = optionalNumber(maxInput);
    const capabilityValue = optionalNumber(outputCapability);
    if (!Number.isFinite(windowValue) || windowValue <= 0) {
      setProblem('上下文窗口需要是大于 0 的数字。');
      return;
    }
    if (!Number.isFinite(outputValue) || outputValue <= 0) {
      setProblem('单次最大输出需要是大于 0 的数字。');
      return;
    }
    if (inputValue !== undefined && (!Number.isFinite(inputValue) || inputValue <= 0)) {
      setProblem('最大输入需要是大于 0 的数字，或留空。');
      return;
    }
    if (capabilityValue !== undefined && (!Number.isFinite(capabilityValue) || capabilityValue <= 0)) {
      setProblem('供应商输出上限需要是大于 0 的数字，或留空。');
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      const value: ModelResource = {
        id: modelId.trim(),
        name: name.trim(),
        providerId,
        window: windowValue,
        maxOutput: outputValue,
        tools,
        jsonObject,
        ...(inputValue !== undefined ? { maxInput: inputValue } : {}),
        ...(capabilityValue !== undefined ? { outputCapability: capabilityValue } : {}),
        ...(row?.value.temperature != null ? { temperature: row.value.temperature } : {}),
        ...(effort === 'enabled' ? { thinking: true } : effort !== 'default' ? { reasoningEffort: effort } : {}),
      };
      await modelApi.save(row, value);
      await onSaved();
      close();
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="model-dialog-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="model-dialog-title">{row ? '编辑模型' : '新建模型'}</h2>
          <p>模型配置会用于工程默认模型和角色引用；真实供应商调用仍需在运行前设置凭据。</p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <div className="proj-grid-2">
            <div className="proj-field">
              <label className="proj-label" htmlFor="lib-model-name">
                显示名称 <span className="proj-required">必填</span>
              </label>
              <input
                ref={nameInput}
                id="lib-model-name"
                value={name}
                disabled={busy}
                autoComplete="off"
                onChange={(event) => {
                  setName(event.target.value);
                  if (problem) setProblem('');
                }}
              />
            </div>
            <div className="proj-field">
              <label className="proj-label" htmlFor="lib-model-id">
                模型 ID <span className="proj-required">必填</span>
              </label>
              <input
                id="lib-model-id"
                value={modelId}
                disabled={busy}
                autoComplete="off"
                placeholder="例如 deepseek-flash"
                onChange={(event) => {
                  setModelId(event.target.value);
                  if (problem) setProblem('');
                }}
              />
            </div>
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="lib-model-provider">
              供应商 <span className="proj-required">必填</span>
            </label>
            {catalog.providers.length ? (
              <select
                id="lib-model-provider"
                value={providerId}
                disabled={busy}
                onChange={(event) => {
                  setProviderId(event.target.value);
                  if (problem) setProblem('');
                }}
              >
                {catalog.providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.value.name}（{provider.value.protocol}）
                  </option>
                ))}
              </select>
            ) : (
              <p className="proj-hint">还没有供应商，请先在模型库新建供应商。</p>
            )}
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="lib-model-effort">默认思考强度</label>
            <select id="lib-model-effort" value={effort} disabled={busy}
              onChange={(event) => setEffort(event.target.value as keyof typeof effortLabels)}>
              {Object.entries(effortLabels).map(([value, label]) =>
                (value !== 'enabled' || row?.value.thinking) && <option key={value} value={value}>{label}</option>
              )}
            </select>
            <p className="proj-hint">可用档位取决于供应商和模型。跟随供应商时不发送思考参数。</p>
          </div>
          <div className="proj-grid-2">
            <div className="proj-field">
              <label className="proj-label" htmlFor="lib-model-window">
                上下文窗口 <span className="proj-required">必填</span>
              </label>
              <input
                id="lib-model-window"
                type="number"
                min={1}
                value={windowSize}
                disabled={busy}
                onChange={(event) => setWindowSize(event.target.value)}
              />
            </div>
            <div className="proj-field">
              <label className="proj-label" htmlFor="lib-model-output">
                单次最大输出 <span className="proj-required">必填</span>
              </label>
              <input
                id="lib-model-output"
                type="number"
                min={1}
                value={maxOutput}
                disabled={busy}
                onChange={(event) => setMaxOutput(event.target.value)}
              />
            </div>
            <div className="proj-field">
              <label className="proj-label" htmlFor="lib-model-input">
                最大输入
              </label>
              <input
                id="lib-model-input"
                type="number"
                min={1}
                value={maxInput}
                disabled={busy}
                placeholder="可选"
                onChange={(event) => setMaxInput(event.target.value)}
              />
            </div>
            <div className="proj-field">
              <label className="proj-label" htmlFor="lib-model-capability">
                供应商输出上限
              </label>
              <input
                id="lib-model-capability"
                type="number"
                min={1}
                value={outputCapability}
                disabled={busy}
                placeholder="可选"
                onChange={(event) => setOutputCapability(event.target.value)}
              />
            </div>
          </div>
          <label className="proj-check">
            <input
              type="checkbox"
              checked={tools}
              disabled={busy}
              onChange={(event) => setTools(event.target.checked)}
            />
            支持原生工具调用
          </label>
          <label className="proj-check">
            <input type="checkbox" checked={jsonObject} disabled={busy}
              onChange={(event) => setJsonObject(event.target.checked)} />
            支持原生 JSON 对象输出（判断 Agent）
          </label>
          <p className="proj-hint">
            <small>模型 ID 会随请求发送给供应商；窗口与输出上限用于运行前检查与上下文估算。</small>
          </p>
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在保存模型…' : ''}
          </p>
          <button
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </button>
          <button type="submit" className="proj-btn primary" disabled={busy}>
            {busy ? '正在保存…' : '保存'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
