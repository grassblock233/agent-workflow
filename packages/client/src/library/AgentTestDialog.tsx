import { useRef, useState, type FormEvent, type RefObject } from 'react';
import type { AgentDefinition, AgentTestResult } from '../api/library';
import { status } from '../api/index';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import { describeProjectError, errorCode } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';
import {
  agentTestInputFields,
  agentTestIssueText,
  formatAgentDefaultValue,
  portBaseType,
  type AgentTestInputField,
} from './agentLogic';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  definition: AgentDefinition;
  onClose: () => void;
};

function initialTestValue(field: AgentTestInputField): string | boolean {
  if (field.defaultValue === undefined) return portBaseType(field.type) === 'Boolean' ? false : '';
  const value = formatAgentDefaultValue(field.type, field.defaultValue);
  return value === undefined ? '' : value;
}

function displayValue(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function failureText(error: unknown): string {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error ?? '');
  const text = code && !message.startsWith(code) ? `${code} ${message}` : message;
  const friendly = agentTestIssueText(text);
  return friendly || describeProjectError(error, 'library');
}

function toolStatus(value: string): string {
  if (value === 'success') return '成功';
  if (value === 'error') return '失败';
  return status(value);
}

export default function AgentTestDialog({ trigger, projectId, definition, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [fields] = useState(() => agentTestInputFields(definition));
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    Object.fromEntries(fields.map((field) => [field.name, initialTestValue(field)])),
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [requestError, setRequestError] = useState('');
  const [result, setResult] = useState<AgentTestResult>();
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose } = useModalDialog({
    dialog,
    trigger,
    initialFocus: () =>
      dialog.current?.querySelector<HTMLElement>(
        '.proj-dialog-body input, .proj-dialog-body textarea, .proj-dialog-body select',
      ),
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const inputs: Record<string, unknown> = {};
    try {
      for (const field of fields) {
        const raw = values[field.name];
        const type = portBaseType(field.type);
        let value: unknown;
        if (type === 'Boolean') value = raw === true || raw === 'true';
        else if (raw === '' || raw === undefined) {
          if (field.required) throw Error('请填写必填项：' + field.name);
          continue;
        } else if (type === 'Number') {
          const number = Number(raw);
          if (!Number.isFinite(number)) throw Error(field.name + ' 必须是数字');
          value = number;
        } else if (type === 'JSON' || !['String', 'File', 'Directory'].includes(type)) {
          try {
            value = JSON.parse(String(raw));
          } catch {
            throw Error(field.name + ' 需要合法 JSON');
          }
        } else {
          value = String(raw);
        }
        inputs[field.name] = value;
      }
    } catch (error) {
      setProblem((error as Error).message);
      setRequestError('');
      return;
    }
    setBusy(true);
    setProblem('');
    setRequestError('');
    try {
      const outcome = await projects.testAgent(projectId, { definition, inputs });
      setResult(outcome);
    } catch (error) {
      setResult(undefined);
      setRequestError(failureText(error));
    } finally {
      setBusy(false);
    }
  }

  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const missing = Array.isArray(result?.missing) ? result.missing : [];
  const replies = Array.isArray(result?.replies) ? result.replies : [];
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  const outputs = result?.outputs && typeof result.outputs === 'object' ? result.outputs : {};
  const input = result?.input ?? { task: '', values: {} };
  const outputEntries = Object.entries(outputs).filter(([key]) => key !== 'text');

  return (
    <dialog
      ref={dialog}
      className="proj-dialog agent-test-dialog"
      aria-labelledby="agent-test-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="agent-test-title">试运行 Agent</h2>
          <p>
            {definition.name || '未命名角色'}
            。试运行使用独立实例，不产生工程运行记录；需要审批的命令或用户提问不会等待，也不会自动批准。
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          {requestError && (
            <p className="proj-alert" role="alert">
              {requestError}
            </p>
          )}
          <section className="agent-test-inputs" aria-label="试运行输入">
            <h3>本次输入</h3>
            {fields.length ? (
              <div className="agent-test-fields">
                {fields.map((field) => {
                  const type = portBaseType(field.type);
                  const value = values[field.name] ?? '';
                  const label = (
                    <span className="agent-test-label">
                      {field.name}
                      {field.required ? ' *' : ''}
                      <small>
                        {field.type}
                        {field.description ? ' · ' + field.description : ''}
                      </small>
                    </span>
                  );
                  if (type === 'Boolean')
                    return (
                      <label className="agent-test-field agent-test-choice" key={field.name}>
                        <input
                          type="checkbox"
                          aria-label={field.name}
                          checked={value === true}
                          disabled={busy}
                          onChange={(event) =>
                            setValues((old) => ({ ...old, [field.name]: event.target.checked }))
                          }
                        />
                        {label}
                      </label>
                    );
                  if (type === 'JSON' || !['String', 'Number', 'File', 'Directory'].includes(type))
                    return (
                      <label className="agent-test-field" key={field.name}>
                        {label}
                        <textarea
                          aria-label={field.name}
                          rows={3}
                          spellCheck={false}
                          value={String(value)}
                          disabled={busy}
                          placeholder={type === 'JSON' ? 'JSON 值' : 'JSON 引用或值'}
                          onChange={(event) =>
                            setValues((old) => ({ ...old, [field.name]: event.target.value }))
                          }
                        />
                      </label>
                    );
                  return (
                    <label className="agent-test-field" key={field.name}>
                      {label}
                      <input
                        aria-label={field.name}
                        type={type === 'Number' ? 'number' : 'text'}
                        value={String(value)}
                        disabled={busy}
                        placeholder={
                          type === 'File'
                            ? '本机文件绝对路径'
                            : type === 'Directory'
                              ? '本机目录绝对路径'
                              : type === 'Number'
                                ? '数字'
                                : ''
                        }
                        onChange={(event) =>
                          setValues((old) => ({ ...old, [field.name]: event.target.value }))
                        }
                      />
                    </label>
                  );
                })}
              </div>
            ) : (
              <p className="proj-hint">这个角色没有可填写的输入；试运行会以空任务启动。</p>
            )}
            <p className="proj-hint">
              输入来自角色的外部输入声明；未填写可选输入时会省略该值。文件与目录请填写本机绝对路径。
            </p>
          </section>
          {result && (
            <section className="agent-test-result" aria-live="polite">
              <header className="agent-test-result-head">
                <div className="lib-row-title">
                  <strong>{result.ok ? '试运行通过' : '试运行未通过'}</strong>
                  <span className={'proj-badge' + (result.ok ? '' : ' warn')}>{status(result.status)}</span>
                  {result.completion && (
                    <span className="proj-badge">
                      {result.completion === 'explicit'
                        ? '显式提交'
                        : result.completion === 'natural'
                          ? '自然结束'
                          : result.completion}
                    </span>
                  )}
                </div>
                <small>
                  步骤 {result.steps ?? 0} · 模型 {result.model || '未记录'} · 角色{' '}
                  {result.agent || '未记录'}
                </small>
              </header>
              {result.reason && (
                <p className="proj-alert" role="alert">
                  {agentTestIssueText(result.reason)}
                </p>
              )}
              {!!errors.length && (
                <div className="proj-alert" role="alert">
                  <span>错误</span>
                  <ul className="agent-test-list">
                    {errors.map((error, index) => (
                      <li key={index}>{agentTestIssueText(error)}</li>
                    ))}
                  </ul>
                </div>
              )}
              {!!missing.length && (
                <div className="proj-alert" role="alert">
                  <span>缺失输出：{missing.join('、')}</span>
                </div>
              )}
              <div className="agent-test-cols">
                <section>
                  <h4>最终回复</h4>
                  <pre className="agent-test-text">
                    {typeof result.text === 'string' && result.text ? result.text : '（无最终回复）'}
                  </pre>
                </section>
                <section>
                  <h4>命名输出</h4>
                  {outputEntries.length ? (
                    <dl className="agent-test-outputs">
                      {outputEntries.map(([key, value]) => (
                        <div key={key}>
                          <dt>
                            <code>{key}</code>
                          </dt>
                          <dd>
                            <pre>{displayValue(value)}</pre>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p className="proj-hint">
                      {missing.length ? '没有提交任何命名输出。' : '没有提交命名输出。'}
                    </p>
                  )}
                  {!!missing.length && (
                    <p className="agent-test-missing">
                      <Icon name="exclamation-triangle" size={12} /> 必填输出未提交：
                      {missing.join('、')}
                    </p>
                  )}
                </section>
              </div>
              <section>
                <h4>实际输入</h4>
                <dl className="agent-test-values">
                  <div>
                    <dt>task</dt>
                    <dd>{input.task || '（空任务）'}</dd>
                  </div>
                  {Object.entries(input.values ?? {})
                    .filter(([key, value]) => !(key === 'task' && value === input.task))
                    .map(([key, value]) => (
                      <div key={key}>
                        <dt>{key}</dt>
                        <dd>{displayValue(value)}</dd>
                      </div>
                    ))}
                </dl>
              </section>
              <section>
                <h4>模型回复（{replies.length}）</h4>
                {replies.length ? (
                  <ol className="agent-test-replies">
                    {replies.map((reply, index) => (
                      <li key={index}>
                        <header className="agent-test-item-head">
                          <strong>
                            步骤 {reply.step} · {reply.kind === 'summary' ? '总结' : '业务'}
                          </strong>
                          <span className="proj-badge">{status(reply.status)}</span>
                          {reply.code && <code className="lib-code">{reply.code}</code>}
                        </header>
                        {reply.usage != null && <small>用量：{displayValue(reply.usage)}</small>}
                        <pre className="agent-test-text">{reply.text || '（无正文）'}</pre>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="proj-hint">没有模型回复记录。</p>
                )}
              </section>
              <section>
                <h4>工具调用（{tools.length}）</h4>
                {tools.length ? (
                  <ul className="agent-test-tools">
                    {tools.map((tool, index) => (
                      <li key={index}>
                        <header className="agent-test-item-head">
                          <strong>{tool.name}</strong>
                          <span className="proj-badge">{toolStatus(tool.status)}</span>
                          {tool.code && <code className="lib-code">{tool.code}</code>}
                        </header>
                        <div className="agent-test-tool-cols">
                          <div>
                            <small>参数</small>
                            <pre>{displayValue(tool.arguments)}</pre>
                          </div>
                          <div>
                            <small>结果</small>
                            {tool.text ? (
                              <pre>{tool.text}</pre>
                            ) : tool.data !== undefined ? (
                              <pre>{displayValue(tool.data)}</pre>
                            ) : (
                              <pre>（无结果）</pre>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="proj-hint">没有工具调用。</p>
                )}
              </section>
            </section>
          )}
          {!result && !requestError && (
            <p className="proj-hint">
              试运行会按当前定义真实调用模型与已授权工具；未提交的必填命名输出会在此显示缺项。
            </p>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在试运行…' : result ? '试运行完成，可修改输入后重试。' : ''}
          </p>
          <button type="button" className="proj-btn" disabled={busy} onClick={requestClose}>
            关闭
          </button>
          <button type="submit" className="proj-btn primary" disabled={busy}>
            {busy ? '正在试运行…' : result || requestError ? '重新试运行' : '开始试运行'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
