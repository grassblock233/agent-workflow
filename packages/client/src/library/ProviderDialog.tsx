import { useRef, useState, type FormEvent, type RefObject } from 'react';
import type { Provider, Resource } from '@weave/core/public';
import { providerApi } from '../api/library';
import Icon from '../primitives/Icon';
import { describeProjectError } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  row?: Resource<Provider>;
  credentialFirst?: boolean;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
};

export default function ProviderDialog({ trigger, row, credentialFirst, onClose, onSaved }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(row?.value.name ?? '新供应商');
  const [baseURL, setBaseURL] = useState(row?.value.baseURL ?? 'https://api.deepseek.com');
  const [protocol, setProtocol] = useState<Provider['protocol']>(row?.value.protocol ?? 'chat');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: credentialFirst ? keyInput : nameInput,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!name.trim()) {
      setProblem('请输入供应商名称。');
      nameInput.current?.focus();
      return;
    }
    if (!baseURL.trim()) {
      setProblem('请输入协议根地址。');
      return;
    }
    try {
      const url = new URL(baseURL.trim());
      if (!['http:', 'https:'].includes(url.protocol)) throw Error();
      if (url.username || url.password || url.search || url.hash) throw Error();
    } catch {
      setProblem('协议根地址需要是不含账号、查询和片段的 http(s) 地址。');
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      const value: Provider = {
        name: name.trim(),
        baseURL: baseURL.trim(),
        protocol,
        ...(row?.value.vendor ? { vendor: row.value.vendor } : {}),
      };
      const saved = await providerApi.save(row, value);
      if (key.trim()) await providerApi.credential(saved.id, saved.version, key);
      await onSaved();
      close();
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
    } finally {
      setBusy(false);
    }
  }

  async function clearCredential() {
    if (!row || busy) return;
    if (!confirm('清除该供应商的凭据？模型需重新设置凭据后才能调用。')) return;
    setBusy(true);
    setProblem('');
    try {
      const current = row;
      await providerApi.credential(current.id, current.version, '');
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
      aria-labelledby="provider-dialog-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="provider-dialog-title">{row ? '编辑供应商' : '新建供应商'}</h2>
          <p>供应商定义协议与地址；凭据只保存在本机服务，不会写入工程目录，也不会在页面回显。</p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="lib-provider-name">
              名称 <span className="proj-required">必填</span>
            </label>
            <input
              ref={nameInput}
              id="lib-provider-name"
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
            <label className="proj-label" htmlFor="lib-provider-url">
              协议根地址 <span className="proj-required">必填</span>
            </label>
            <input
              id="lib-provider-url"
              value={baseURL}
              disabled={busy}
              autoComplete="off"
              placeholder="https://api.deepseek.com"
              onChange={(event) => {
                setBaseURL(event.target.value);
                if (problem) setProblem('');
              }}
            />
            <small>例如 `https://api.deepseek.com`；路径与查询参数请写在模型配置前确认供应商要求。</small>
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="lib-provider-protocol">
              协议
            </label>
            <select
              id="lib-provider-protocol"
              value={protocol}
              disabled={busy}
              onChange={(event) => {
                setProtocol(event.target.value === 'responses' ? 'responses' : 'chat');
                if (problem) setProblem('');
              }}
            >
              <option value="chat">Chat Completions</option>
              <option value="responses">Responses</option>
            </select>
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="lib-provider-key">
              凭据{' '}
              <small>
                {row ? (row.value.available ? '当前可用，留空保持不变' : '当前未设置') : '可选'}
              </small>
            </label>
            <input
              ref={keyInput}
              id="lib-provider-key"
              type="password"
              autoComplete="new-password"
              value={key}
              disabled={busy}
              placeholder={row ? '输入新凭据以替换；不会显示已保存内容' : '可稍后在列表的“设置凭据”中填写'}
              onChange={(event) => {
                setKey(event.target.value);
                if (problem) setProblem('');
              }}
            />
            <small>
              <Icon name="lock" size={11} />{' '}
              凭据只提交到本机服务；保存后列表显示“凭据可用/缺少凭据”，不显示原文。
            </small>
          </div>
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在保存供应商…' : ''}
          </p>
          <button
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </button>
          {row && (
            <button
              type="button"
              className="proj-btn danger"
              disabled={busy}
              onClick={() => void clearCredential()}
            >
              清除凭据
            </button>
          )}
          <button type="submit" className="proj-btn primary" disabled={busy}>
            {busy ? '正在保存…' : '保存'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
