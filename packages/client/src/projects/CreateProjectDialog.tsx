import Select from '../primitives/Select';
import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { ModelResource, ProjectInfo, ProjectTemplateSummary, Resource } from '@weave/contracts';
import { projects } from '../api/projects';
import { desktopBridge, pickDesktopDirectory } from '../desktop/bridge';
import Icon from '../primitives/Icon';
import DirectoryDialog from './DirectoryDialog';
import { clientSessionId } from './lease';
import { createProjectProblem, describeProjectError, modelOptionLabel, prerequisiteLabel } from './logic';
import { useModalDialog } from './useModalDialog';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  templates?: ProjectTemplateSummary[];
  templatesError?: string;
  reloadTemplates: () => void;
  models?: Resource<ModelResource>[];
  modelsError?: string;
  reloadModels: () => void;
  onClose: () => void;
  onCreated: (project: ProjectInfo) => void | Promise<void>;
};

export default function CreateProjectDialog({
  trigger,
  templates,
  templatesError,
  reloadTemplates,
  models,
  modelsError,
  reloadModels,
  onClose,
  onCreated,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const dirTrigger = useRef<HTMLButtonElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [templateId, setTemplateId] = useState<string>();
  const [modelId, setModelId] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [directoryFallback, setDirectoryFallback] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const bridge = useMemo(() => desktopBridge(), []);

  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: nameInput,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  useEffect(() => {
    if (templateId && templates?.some((template) => template.id === templateId)) return;
    if (templateId === undefined && templates === undefined) return;
    const fallback = templates?.find((template) => template.id === 'blank')?.id ?? templates?.[0]?.id;
    if (fallback !== templateId) setTemplateId(fallback);
  }, [templates, templateId]);

  useEffect(
    () => () => {
      abort.current?.abort();
      abort.current = null;
    },
    [],
  );

  const selectedTemplate = templates?.find((template) => template.id === templateId);
  const templatesLoading = templates === undefined && !templatesError;

  async function chooseDirectory() {
    if (busy) return;
    setDirectoryFallback(false);
    if (!bridge) {
      setChoosing(true);
      return;
    }
    const choice = await pickDesktopDirectory('create-project', path || undefined, bridge);
    if (choice.status === 'cancelled') return;
    if (choice.status === 'selected') {
      setPath(choice.path);
      if (problem) setProblem('');
      return;
    }
    // 原生目录对话框不可用时回退现有页面内目录选择，并明确提示当前选择方式。
    setDirectoryFallback(true);
    setChoosing(true);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || templatesLoading) return;
    const invalid = createProjectProblem({ name, path });
    if (invalid) {
      setProblem(invalid);
      if (!name.trim()) nameInput.current?.focus();
      else dirTrigger.current?.focus();
      return;
    }
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setProblem('');
    try {
      const project = await projects.create(
        {
          name: name.trim(),
          path,
          ...(templateId ? { templateId } : {}),
          ...(modelId ? { defaultModelId: modelId } : {}),
          session: clientSessionId(),
        },
        controller.signal,
      );
      try {
        await onCreated(project);
      } catch (failure) {
        if (!controller.signal.aborted) setProblem(describeProjectError(failure, 'create'));
        return;
      }
      close();
    } catch (error) {
      if (!controller.signal.aborted) setProblem(describeProjectError(error, 'create'));
    } finally {
      if (abort.current === controller) {
        abort.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <>
      <dialog
        ref={dialog}
        className="proj-dialog proj-create-dialog"
        aria-labelledby="proj-create-title"
        onCancel={onCancel}
      >
        <form className="proj-dialog-layout" onSubmit={submit} noValidate>
          <header className="proj-dialog-head">
            <h2 id="proj-create-title">新建工程</h2>
            <p>填写名称、选择目录和模板。模板内容会复制到新工程，之后修改不会影响原模板。</p>
          </header>
          <div className="proj-dialog-body">
            {problem && (
              <p className="proj-alert" role="alert">
                {problem}
              </p>
            )}
            <div className="proj-field">
              <label className="proj-label" htmlFor="proj-create-name">
                工程名称 <span className="proj-required">必填</span>
              </label>
              <input
                ref={nameInput}
                id="proj-create-name"
                type="text"
                autoComplete="off"
                placeholder="例如：需求分析工作台"
                value={name}
                disabled={busy}
                onChange={(event) => {
                  setName(event.target.value);
                  if (problem) setProblem('');
                }}
              />
            </div>
            <div className="proj-field">
              <span className="proj-label" id="proj-create-dir-label">
                工程目录 <span className="proj-required">必填</span>
              </span>
              <div className="proj-path-pick">
                <p className={'proj-path' + (path ? '' : ' is-empty')}>
                  <Icon name={path ? 'folder-fill' : 'folder2'} size={16} />
                  <code>{path || '尚未选择目录'}</code>
                </p>
                <button
                  ref={dirTrigger}
                  type="button"
                  className="proj-btn"
                  aria-describedby="proj-create-dir-label"
                  aria-disabled={busy || undefined}
                  onClick={() => {
                    void chooseDirectory();
                  }}
                >
                  选择目录
                </button>
              </div>
              <small>工程数据保存在该目录的 .weave/ 下；请选择已存在且可写的文件夹。</small>
            </div>
            <section className="proj-field" aria-labelledby="proj-create-template-label">
              <span className="proj-label" id="proj-create-template-label">
                工程模板
              </span>
              {templatesLoading ? (
                <p className="proj-hint" role="status">
                  正在读取工程模板…
                </p>
              ) : templatesError ? (
                <div className="proj-alert proj-inline-alert" role="alert">
                  <span>无法读取工程模板：{templatesError}</span>
                  <button type="button" className="proj-btn" onClick={reloadTemplates}>
                    重试
                  </button>
                </div>
              ) : !templates?.length ? (
                <p className="proj-hint">当前没有可用模板，将创建一个不含预置工作流的空白工程。</p>
              ) : (
                <div
                  className="proj-template-choices"
                  role="radiogroup"
                  aria-labelledby="proj-create-template-label"
                >
                  {templates.map((template) => (
                    <label
                      key={template.id}
                      className={'proj-template-choice' + (templateId === template.id ? ' is-picked' : '')}
                    >
                      <input
                        type="radio"
                        name="proj-template"
                        value={template.id}
                        checked={templateId === template.id}
                        disabled={busy}
                        onChange={() => {
                          setTemplateId(template.id);
                          if (problem) setProblem('');
                        }}
                      />
                      <span>
                        <strong>{template.name}</strong>
                        <small>{template.description}</small>
                        <small className="proj-template-counts">
                          {template.workflows.length} 个工作流 · {template.agents.length} 个角色
                        </small>
                      </span>
                    </label>
                  ))}
                </div>
              )}
              {selectedTemplate && (
                <div className="proj-template-detail" aria-live="polite">
                  <TemplateDetail template={selectedTemplate} />
                </div>
              )}
              {!templatesLoading && !templatesError && !templates?.length && (
                <p className="proj-template-detail proj-hint">
                  空白工程创建后会有一个空白工作流，可直接在画布上添加节点。
                </p>
              )}
            </section>
            <div className="proj-field">
              <label className="proj-label" htmlFor="proj-create-model">
                默认模型 <small>可选</small>
              </label>
              {models === undefined && !modelsError ? (
                <p className="proj-hint" role="status">
                  正在读取本机模型…
                </p>
              ) : modelsError ? (
                <div className="proj-alert proj-inline-alert" role="alert">
                  <span>无法读取本机模型：{modelsError}</span>
                  <button type="button" className="proj-btn" onClick={reloadModels}>
                    重试
                  </button>
                </div>
              ) : (
                <Select
                  id="proj-create-model"
                  value={modelId}
                  disabled={busy}
                  onChange={(event) => {
                    setModelId(event.target.value);
                    if (problem) setProblem('');
                  }}
                >
                  <option value="">
                    {models?.find(model => model.id === 'default')?.value.id ?? '使用默认模型'}
                  </option>
                  {(models ?? []).filter(model => model.id !== 'default').map((model) => (
                    <option key={model.id} value={model.id}>
                      {modelOptionLabel(model)}
                    </option>
                  ))}
                </Select>
              )}
              <small>创建时可暂不配置模型，运行前再补充检查。</small>
            </div>
          </div>
          <footer className="proj-dialog-foot">
            <p className="proj-foot-status" role="status">
              {busy ? '正在创建工程…' : ''}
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
              disabled={busy || templatesLoading}
              aria-disabled={busy || undefined}
            >
              {busy ? '正在创建…' : '创建工程'}
            </button>
          </footer>
        </form>
      </dialog>
      {choosing && (
        <DirectoryDialog
          trigger={dirTrigger}
          title="选择工程目录"
          description={
            (directoryFallback
              ? '系统目录选择器不可用，已切换到页面内目录选择并保留已填表单。'
              : '') + '浏览本机文件夹，选择用于保存新工程的目录。取消不会产生任何记录。'
          }
          confirmLabel="选择此目录"
          confirmingLabel="正在选择目录…"
          onClose={() => {
            setChoosing(false);
            setDirectoryFallback(false);
          }}
          onSelect={(selected) => {
            setPath(selected);
            if (problem) setProblem('');
          }}
        />
      )}
    </>
  );
}

export function TemplateDetail({ template }: { template: ProjectTemplateSummary }) {
  return (
    <div className="proj-template-grid">
      <div>
        <h4>
          <Icon name="diagram-3" size={14} /> 工作流
        </h4>
        {template.workflows.length ? (
          <ul>
            {template.workflows.map((workflow) => (
              <li key={workflow.id}>
                <span>{workflow.name}</span>
                <small>{workflow.nodes} 个节点</small>
              </li>
            ))}
          </ul>
        ) : (
          <p className="proj-hint">无预置工作流</p>
        )}
      </div>
      <div>
        <h4>
          <Icon name="person" size={14} /> 角色
        </h4>
        {template.agents.length ? (
          <ul>
            {template.agents.map((agent) => (
              <li key={agent.id}>
                <span>{agent.name}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="proj-hint">无预置角色</p>
        )}
      </div>
      <div>
        <h4>
          <Icon name="exclamation-triangle" size={14} /> 运行前提
        </h4>
        {template.prerequisites.length ? (
          <ul>
            {template.prerequisites.map((item) => (
              <li key={item}>
                <span>{prerequisiteLabel(item)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="proj-hint">无额外前提</p>
        )}
      </div>
    </div>
  );
}
