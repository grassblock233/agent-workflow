import { useRef, useState, type FormEvent, type RefObject } from 'react';
import type { ProjectModule } from '@weave/core/public';
import type { LibraryReference } from '../api/library';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import { describeProjectError } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';
import { blankModuleValue } from '../workflow/moduleLogic';
import { referenceLabel } from './logic';

export function ModuleMetaDialog({
  trigger,
  projectId,
  mode,
  source,
  initialId,
  onClose,
  onDone,
}: {
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  mode: 'new' | 'copy';
  source?: ProjectModule;
  initialId?: string;
  onClose: () => void;
  onDone: (message: string) => Promise<void> | void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [id, setId] = useState(mode === 'copy' ? (initialId ?? '') : '');
  const [name, setName] = useState(mode === 'copy' ? (source?.name ?? '模块') + ' 副本' : '新模块');
  const [description, setDescription] = useState(mode === 'copy' ? (source?.description ?? '') : '');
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
      setProblem('请输入模块名称。');
      nameInput.current?.focus();
      return;
    }
    const trimmedId = id.trim();
    if (
      trimmedId &&
      (trimmedId.length > 128 ||
        trimmedId === '.' ||
        trimmedId === '..' ||
        trimmedId.startsWith('.') ||
        /[\\/\0\r\n]/.test(trimmedId))
    ) {
      setProblem('模块 ID 不能包含斜杠或换行，不能以点开头，且长度不超过 128。');
      return;
    }
    if (mode === 'copy' && !source?.graph) {
      setProblem('这个模块缺少可调用的图，无法复制。');
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      let value: ProjectModule;
      if (mode === 'copy' && source) {
        value = {
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
          graph: structuredClone(source.graph),
          ...(source.layout ? { layout: structuredClone(source.layout) } : {}),
        };
      } else {
        value = blankModuleValue(name.trim(), description);
      }
      await projects.createModule(projectId, {
        value,
        ...(trimmedId ? { id: trimmedId } : {}),
      });
      await onDone(mode === 'copy' ? `已复制模块为“${value.name}”。` : `已新建模块“${value.name}”。`);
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
      aria-labelledby="module-meta-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="module-meta-title">{mode === 'copy' ? '复制模块' : '新建模块'}</h2>
          <p>
            {mode === 'copy'
              ? '基于现有模块的图创建独立的工程模块；复制后可单独编辑。'
              : '创建一个带默认入口、出口与 task 端口的空白工程模块；创建后可在模块库中编辑图。'}
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="module-meta-id">
              工程内 ID {mode === 'new' && <small>可留空自动生成</small>}
            </label>
            <input
              id="module-meta-id"
              value={id}
              disabled={busy}
              autoComplete="off"
              placeholder="留空自动生成"
              onChange={(event) => {
                setId(event.target.value);
                if (problem) setProblem('');
              }}
            />
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="module-meta-name">
              名称 <span className="proj-required">必填</span>
            </label>
            <input
              ref={nameInput}
              id="module-meta-name"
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
            <label className="proj-label" htmlFor="module-meta-description">
              说明
            </label>
            <input
              id="module-meta-description"
              value={description}
              disabled={busy}
              autoComplete="off"
              placeholder="这个模块的职责与公开接口"
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在保存模块…' : ''}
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
            {busy ? '正在保存…' : mode === 'copy' ? '复制模块' : '创建模块'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

export function ModuleReferencesDialog({
  trigger,
  title,
  references,
  onClose,
}: {
  trigger: RefObject<HTMLElement | null>;
  title: string;
  references: LibraryReference[];
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel, requestClose } = useModalDialog({ dialog, trigger, onClose });
  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="module-refs-title"
      onCancel={onCancel}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="module-refs-title">模块引用 · {title}</h2>
          <p>引用按最新版工作流计算，包含子图内的模块节点。</p>
        </header>
        <div className="proj-dialog-body">
          {references.length ? (
            <ul className="lib-ref-list">
              {references.map((reference, index) => (
                <li key={index}>
                  <Icon name="diagram-3" size={13} />
                  <span>{referenceLabel(reference)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="proj-hint">这个模块当前没有被工作流引用。</p>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" />
          <button type="button" className="proj-btn" onClick={requestClose}>
            关闭
          </button>
        </footer>
      </div>
    </dialog>
  );
}
