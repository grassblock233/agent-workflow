import Select from '../primitives/Select';
import { useRef, useState, type RefObject } from 'react';
import type { ModelResource, Provider, Resource } from '@weave/contracts';
import { libraryApi } from '../api/library';
import Icon from '../primitives/Icon';
import { modelOptionLabel } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';
import {
  normalizeProviderTest,
  providerTestFromError,
  providerTestRequestText,
  type ProviderTestSummary,
} from './logic';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  provider: Resource<Provider>;
  models: Resource<ModelResource>[];
  initialModelId?: string;
  defaultModelId?: string;
  onClose: () => void;
};

export default function ProviderTestDialog({
  trigger,
  provider,
  models,
  initialModelId,
  defaultModelId,
  onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [modelId, setModelId] = useState(() => {
    if (initialModelId && models.some((model) => model.id === initialModelId)) return initialModelId;
    if (defaultModelId && models.some((model) => model.id === defaultModelId)) return defaultModelId;
    return models[0]?.id ?? '';
  });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProviderTestSummary>();
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose } = useModalDialog({
    dialog,
    trigger,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function run() {
    if (busy || !modelId) return;
    setBusy(true);
    setProblem('');
    setResult(undefined);
    try {
      const payload = await libraryApi.testProvider(provider.id, modelId);
      setResult(normalizeProviderTest(payload));
    } catch (error) {
      setResult(providerTestFromError(error));
    } finally {
      setBusy(false);
    }
  }

  const selectedModel = models.find((model) => model.id === modelId);
  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="provider-test-title"
      onCancel={onCancel}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="provider-test-title">测试连接</h2>
          <p>
            {provider.value.name} · {provider.value.baseURL} · {provider.value.protocol}
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <div className="proj-notice">
            <Icon name="exclamation-triangle" size={14} />
            <span>
              测试连接会向该供应商发送一次最小模型请求，可能产生少量费用。请求不会读取或显示已保存的凭据内容。
            </span>
          </div>
          {models.length ? (
            <div className="proj-field">
              <label className="proj-label" htmlFor="lib-test-model">
                用于测试的模型
              </label>
              <Select
                id="lib-test-model"
                value={modelId}
                disabled={busy}
                onChange={(event) => {
                  setModelId(event.target.value);
                  setResult(undefined);
                }}
              >
                {models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {modelOptionLabel(model)}
                  </option>
                ))}
              </Select>
              <small>
                凭据状态：
                {provider.value.available ? '凭据可用' : '缺少凭据（测试会直接报告缺少凭据，不会发送请求）'}
              </small>
            </div>
          ) : (
            <p className="proj-alert" role="alert">
              该供应商下还没有模型。请先新建模型，再执行连接测试。
            </p>
          )}
          {result && (
            <div className={'lib-test-result ' + (result.ok ? 'is-ok' : 'is-fail')} role="status">
              <header>
                <Icon name={result.ok ? 'check-lg' : 'exclamation-triangle'} size={16} />
                <strong>{result.ok ? '连接成功' : result.label}</strong>
                {result.code && <code>{result.code}</code>}
                {result.durationMs != null && <small>{Math.round(result.durationMs)} ms</small>}
              </header>
              <p>{result.message}</p>
              <small>
                请求发送：{providerTestRequestText(result.requestSent)}
                {selectedModel ? ' · 模型 ' + selectedModel.value.id : ''}
              </small>
            </div>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在测试连接…' : ''}
          </p>
          <button
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            关闭
          </button>
          <button
            type="button"
            className="proj-btn primary"
            disabled={busy || !modelId}
            onClick={() => void run()}
          >
            <Icon name="play-fill" size={13} />
            {busy ? '正在测试…' : result ? '重新测试' : '发送测试请求'}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
