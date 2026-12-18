import { useRef, useState, type FormEvent } from 'react';
import { useModalDialog } from '../projects/useModalDialog';
import { encapsulationFormErrors, type EncapsulationPlan } from './encapsulate';

export type EncapsulateConfirm = {
  name: string;
  description: string;
  inputNames: string[];
  outputNames: string[];
};

export default function EncapsulateDialog({
  plan,
  labels,
  onClose,
  onConfirm,
}: {
  plan: EncapsulationPlan;
  labels: Record<string, string>;
  onClose: () => void;
  onConfirm: (values: EncapsulateConfirm) => Promise<void> | void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('新模块');
  const [description, setDescription] = useState('');
  const [inputNames, setInputNames] = useState(() => plan.boundaryInputs.map((part) => part.name));
  const [outputNames, setOutputNames] = useState(() => plan.boundaryOutputs.map((part) => part.name));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    initialFocus: nameInput,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });
  const errors = encapsulationFormErrors(name, inputNames, outputNames);
  const blocked = plan.blockers.length > 0;
  const labelOf = (id: string) => labels[id] || id;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (blocked) {
      setProblem('请先处理跨边界连线后再封装。');
      return;
    }
    if (errors.length) {
      setProblem(errors.join(' '));
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await onConfirm({
        name: name.trim(),
        description: description.trim(),
        inputNames: inputNames.map((value) => value.trim()),
        outputNames: outputNames.map((value) => value.trim()),
      });
      close();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="proj-dialog encapsulate-dialog"
      aria-labelledby="encapsulate-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="encapsulate-title">封装为模块</h2>
          <p>
            将选中的 {plan.nodes.length} 个节点和 {plan.internalEdges.length}{' '}
            条内部连线封装为工程模块。跨边界的数据连线会转为公开端口，外部连线自动改接到新模块节点。
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          {blocked && (
            <div className="proj-alert" role="alert">
              <span>以下跨边界连线无法安全保留，请先移除或调整：</span>
              <ul className="encapsulate-blockers">
                {plan.blockers.map((message, index) => (
                  <li key={index}>{message}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="encapsulate-name">
              模块名称 <span className="proj-required">必填</span>
            </label>
            <input
              ref={nameInput}
              id="encapsulate-name"
              value={name}
              disabled={busy || blocked}
              autoComplete="off"
              onChange={(event) => {
                setName(event.target.value);
                if (problem) setProblem('');
              }}
            />
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="encapsulate-description">
              模块说明
            </label>
            <textarea
              id="encapsulate-description"
              rows={2}
              value={description}
              disabled={busy || blocked}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
          <section className="encapsulate-section">
            <h3>选中节点</h3>
            <ul className="encapsulate-node-list">
              {plan.nodes.map((node) => (
                <li key={node.id}>
                  <strong>{labelOf(node.id)}</strong>
                  <code>{node.id}</code>
                </li>
              ))}
            </ul>
          </section>
          <section className="encapsulate-section">
            <h3>公开输入（{plan.boundaryInputs.length}）</h3>
            {plan.boundaryInputs.length ? (
              <div className="encapsulate-port-list">
                {plan.boundaryInputs.map((part, index) => (
                  <div className="encapsulate-port" key={part.key}>
                    <div className="encapsulate-port-info">
                      <small>
                        {labelOf(part.source[0])} · {part.source[1]} → {labelOf(part.target[0])} ·{' '}
                        {part.target[1]}
                      </small>
                      <span className="proj-badge">{part.type}</span>
                    </div>
                    <label className="encapsulate-port-name">
                      <span>公开输入名</span>
                      <input
                        aria-label={`输入端口 ${index + 1} 名称`}
                        value={inputNames[index] ?? ''}
                        disabled={busy || blocked}
                        autoComplete="off"
                        onChange={(event) =>
                          setInputNames((current) =>
                            current.map((value, i) => (i === index ? event.target.value : value)),
                          )
                        }
                      />
                    </label>
                  </div>
                ))}
              </div>
            ) : (
              <p className="proj-hint">没有跨边界的输入数据连线。</p>
            )}
          </section>
          <section className="encapsulate-section">
            <h3>公开输出（{plan.boundaryOutputs.length}）</h3>
            {plan.boundaryOutputs.length ? (
              <div className="encapsulate-port-list">
                {plan.boundaryOutputs.map((part, index) => (
                  <div className="encapsulate-port" key={part.key}>
                    <div className="encapsulate-port-info">
                      <small>
                        {labelOf(part.source[0])} · {part.source[1]} →{' '}
                        {part.targets.map((target) => `${labelOf(target[0])} · ${target[1]}`).join('、')}
                      </small>
                      <span className="proj-badge">{part.type}</span>
                    </div>
                    <label className="encapsulate-port-name">
                      <span>公开输出名</span>
                      <input
                        aria-label={`输出端口 ${index + 1} 名称`}
                        value={outputNames[index] ?? ''}
                        disabled={busy || blocked}
                        autoComplete="off"
                        onChange={(event) =>
                          setOutputNames((current) =>
                            current.map((value, i) => (i === index ? event.target.value : value)),
                          )
                        }
                      />
                    </label>
                  </div>
                ))}
              </div>
            ) : (
              <p className="proj-hint">没有跨边界的输出数据连线。</p>
            )}
          </section>
          {!blocked && errors.length > 0 && (
            <p className="proj-hint" role="status">
              {errors.join(' ')}
            </p>
          )}
          <p className="proj-hint">
            模块内部的 start/end
            节点会自动生成并平移到模块画布左上角；外部节点布局保持不变。创建失败时不会修改当前图。
          </p>
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在创建模块…' : ''}
          </p>
          <button
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </button>
          <button
            type="submit"
            className="proj-btn primary"
            disabled={busy || blocked || errors.length > 0}
          >
            {busy ? '正在创建…' : '创建模块并替换'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
