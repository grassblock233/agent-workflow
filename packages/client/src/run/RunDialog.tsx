import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { Resource, Workflow } from '@weave/core/public';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import { toText } from '../api/index';
import type { RunInputField } from './types';
import { describeValidation } from '../workflow/validation';
import './run.css';

const base = (type: string) => type.replace(/\?$/, '');

export default function RunDialog({
  projectId,
  workflow,
  trigger,
  onClose,
  onLocate,
  onStarted,
}: {
  projectId: string;
  workflow: Resource<Workflow>;
  trigger?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onLocate: (message: string) => void;
  onStarted: (runId: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState<RunInputField[]>();
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [error, setError] = useState('');
  const [loading, setLoading] = useState('');
  const [busy, setBusy] = useState(false);
  const opener = trigger?.current ?? null;

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => {
      modal.close();
      opener?.focus();
    };
  }, [opener]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading('正在读取运行表单…');
    projects.workflowForm(projectId, workflow.id, controller.signal)
      .then((fields) => {
        if (controller.signal.aborted) return;
        setForm(fields);
        setValues(
          Object.fromEntries(
            fields.map((field) => {
              const value = field.defaultValue;
              return [
                field.key,
                typeof value === 'boolean' ? value : value === undefined || value === null ? '' : typeof value === 'string' ? value : toText(value),
              ];
            }),
          ),
        );
        setLoading('');
        requestAnimationFrame(() => first.current?.focus());
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setLoading('');
          setError((e as Error).message);
        }
      });
    return () => controller.abort();
  }, [projectId, workflow.id]);

  function parseField(field: RunInputField, raw: string | boolean): unknown {
    const type = base(field.type);
    if (type === 'Boolean') return raw === true || raw === 'true';
    if (raw === '' || raw === undefined) return undefined;
    if (type === 'Number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw Error(field.name + ' 必须是数字');
      return n;
    }
    if (type === 'JSON' || !['String', 'File', 'Directory'].includes(type)) {
      if (typeof raw !== 'string') return raw;
      try {
        return JSON.parse(raw);
      } catch {
        if (type === 'JSON') throw Error(field.name + ' 需要 JSON');
        return raw;
      }
    }
    return String(raw);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !form) return;
    setBusy(true);
    setError('');
    try {
      const inputs: Record<string, unknown> = {};
      for (const field of form) {
        const raw = values[field.key];
        const value = parseField(field, raw ?? '');
        if (value === undefined || value === '') {
          if (field.required) throw Error('请填写必填项：' + field.name);
          continue;
        }
        inputs[field.key] = value;
      }
      const started = await projects.startRun(projectId, {
        workflowId: workflow.id,
        version: workflow.version,
        inputs,
      });
      onClose();
      onStarted(started.runId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="run-dialog"
      aria-labelledby="run-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form className="run-form" onSubmit={submit} noValidate>
        <header className="run-dialog-head">
          <div>
            <h2 id="run-dialog-title">运行工作流</h2>
            <p>
              {workflow.value.name}
            </p>
          </div>
          <button type="button" className="proj-btn" onClick={onClose} disabled={busy}>
            取消
          </button>
        </header>
        {loading && (
          <p className="run-hint" role="status">
            {loading}
          </p>
        )}
        {error && (
          <p className="proj-alert" role="alert">
            {describeValidation(error, workflow.value.graph, true)}
            {/^root[ /]/.test(error) && (
              <button type="button" className="proj-btn" onClick={() => onLocate(error)}>
                返回编辑并定位问题
              </button>
            )}
          </p>
        )}
        {form && !form.length && <p className="run-hint">该工作流没有需要填写的运行输入，可以直接启动。</p>}
        {form && !!form.length && (
          <div className="run-fields">
            {form.map((field, index) => {
              const type = base(field.type);
              const value = values[field.key] ?? '';
              const label = (
                <span className="run-field-label">
                  {field.name}
                  {field.required ? ' *' : ''}
                  <small>
                    {field.type}
                    {field.key !== field.name ? ' · ' + field.key : ''}
                    {field.description ? ' · ' + field.description : ''}
                  </small>
                </span>
              );
              if (type === 'Boolean')
                return (
                  <label className="run-field run-choice" key={field.key}>
                    <input
                      type="checkbox"
                      checked={value === true}
                      onChange={(e) => setValues((old) => ({ ...old, [field.key]: e.target.checked }))}
                    />
                    {label}
                  </label>
                );
              if (!['Number', 'File', 'Directory'].includes(type))
                return (
                  <label className="run-field" key={field.key}>
                    {label}
                    <textarea
                      ref={index === 0 ? (first as never) : undefined}
                      rows={3}
                      spellCheck={false}
                      value={String(value)}
                      placeholder={type === 'String' ? '' : type === 'JSON' ? 'JSON 值' : 'JSON 引用或值'}
                      onChange={(e) => setValues((old) => ({ ...old, [field.key]: e.target.value }))}
                    />
                  </label>
                );
              return (
                <label className="run-field" key={field.key}>
                  {label}
                  <input
                    ref={index === 0 ? first : undefined}
                    type={type === 'Number' ? 'number' : 'text'}
                    value={String(value)}
                    placeholder={type === 'File' ? '本机文件绝对路径' : type === 'Directory' ? '本机目录绝对路径' : ''}
                    onChange={(e) => setValues((old) => ({ ...old, [field.key]: e.target.value }))}
                  />
                </label>
              );
            })}
            <p className="run-hint">
              <Icon name="exclamation-triangle" size={12} /> 运行输入会随本次运行保存；项目中的图与默认值保持不变。
            </p>
          </div>
        )}
        <footer className="run-dialog-foot">
          <button type="button" className="proj-btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className="proj-btn primary" disabled={busy || !form}>
            {busy ? '正在启动…' : '启动运行'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
