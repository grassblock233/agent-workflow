import { useRef, useState, type FormEvent, type RefObject } from 'react';
import Icon from '../primitives/Icon';
import { simpleError, workflowNameProblem } from './logic';
import { useModalDialog } from './useModalDialog';

type Props = {
  mode?: 'create' | 'copy' | 'rename' | 'module';
  trigger?: RefObject<HTMLElement | null>;
  defaultName: string;
  onClose: () => void;
  onSubmitName: (name: string) => Promise<void>;
  onSubmitError?: (error: unknown) => void;
};

export default function NewWorkflowDialog({
  mode = 'create',
  trigger,
  defaultName,
  onClose,
  onSubmitName,
  onSubmitError,
}: Props) {
  const { title, description, submitLabel } = {
    module: {
      title: '另存到模块库',
      description: '保存当前实例的独立副本。后续修改不会影响画布中的实例。',
      submitLabel: '保存模块',
    },
    create: {
      title: '新建工作流',
      description: '新工作流将用户输入连接到出口。创建后可以直接编辑输入正文。',
      submitLabel: '创建工作流',
    },
    copy: {
      title: '另存为副本',
      description: '将当前草稿保存为独立工作流，原工作流保持不变。',
      submitLabel: '保存副本',
    },
    rename: {
      title: '重命名工作流',
      description: '名称会更新到当前草稿，保存工作流后生效。',
      submitLabel: '确认重命名',
    },
  }[mode];
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(defaultName);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: input,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const invalid = workflowNameProblem(name);
    if (invalid) {
      setProblem(invalid);
      input.current?.focus();
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await onSubmitName(name.trim());
      close();
    } catch (error) {
      if (onSubmitError) onSubmitError(error);
      else setProblem(simpleError(error, title + '失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="proj-new-workflow-title"
      aria-describedby="proj-new-workflow-description"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="proj-new-workflow-title">{title}</h2>
          <p id="proj-new-workflow-description">{description}</p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="proj-new-workflow-name">
              {mode === 'module' ? '模块名称' : '工作流名称'} <span className="proj-required">必填</span>
            </label>
            <input
              ref={input}
              id="proj-new-workflow-name"
              type="text"
              autoComplete="off"
              value={name}
              disabled={busy}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => {
                setName(event.target.value);
                if (problem) setProblem('');
              }}
            />
          </div>
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在处理…' : ''}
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
            disabled={busy}
            aria-disabled={busy || undefined}
          >
            <Icon name={mode === 'create' ? 'plus-lg' : 'check-lg'} size={14} />
            {busy ? '正在处理…' : submitLabel}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
