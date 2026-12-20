import { useRef, useState, type FormEvent, type RefObject } from 'react';
import type { Resource, Workflow } from '@weave/contracts';
import Icon from '../primitives/Icon';
import { simpleError, workflowNameProblem } from './logic';
import { useModalDialog } from './useModalDialog';

type Props = {
  mode?: 'create' | 'copy' | 'rename' | 'module' | 'template';
  trigger?: RefObject<HTMLElement | null>;
  defaultName: string;
  onClose: () => void;
  templates?: Resource<Workflow>[];
  initialTemplate?: string;
  onSubmitName: (name: string, template?: Workflow) => Promise<void>;
  onSubmitError?: (error: unknown) => void;
};

export default function NewWorkflowDialog({
  mode = 'create',
  trigger,
  defaultName,
  templates = [],
  initialTemplate = '',
  onClose,
  onSubmitName,
  onSubmitError,
}: Props) {
  const { title, description, submitLabel } = {
    template: {
      title: '保存为模板',
      description: '将当前草稿和布局保存到「我的模板」，本机其他工程也可使用。模板包含输入正文和节点配置，请先检查敏感内容。',
      submitLabel: '保存模板',
    },
    module: {
      title: '另存到模块库',
      description: '保存当前实例的独立副本。后续修改不会影响画布中的实例。',
      submitLabel: '保存模块',
    },
    create: {
      title: '新建工作流',
      description: '选择空白工作流或从模板创建独立副本。',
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
  const [templateId, setTemplateId] = useState(initialTemplate);
  const selected = templates.find(row => row.id === templateId);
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
      setProblem(mode === 'template' ? '请输入模板名称。' : invalid);
      input.current?.focus();
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      if (templateId && !selected) throw Error('模板已不可用，请重新选择。');
      await onSubmitName(name.trim(), selected?.value);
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
          {mode === 'create' && (
            <div className="proj-field">
              <label className="proj-label" htmlFor="workflow-template">工作流模板</label>
              <select id="workflow-template" value={templateId} disabled={busy}
                onChange={event => setTemplateId(event.target.value)}>
                <option value="">空白工作流</option>
                {[true, false].map(builtIn => {
                  const rows = templates.filter(row => !!row.value.builtIn === builtIn);
                  return rows.length > 0 && (
                    <optgroup key={String(builtIn)} label={builtIn ? '内置模板' : '我的模板'}>
                      {rows.map(row => <option key={row.id} value={row.id}>{row.value.name}</option>)}
                    </optgroup>
                  );
                })}
              </select>
              <small className="proj-hint">
                {selected ? selected.value.graph.nodes.map(n => n.label || n.id).join(' · ') : '用户输入连接到出口'}
              </small>
            </div>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="proj-new-workflow-name">
              {mode === 'template' ? '模板名称' : mode === 'module' ? '模块名称' : '工作流名称'} <span className="proj-required">必填</span>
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
