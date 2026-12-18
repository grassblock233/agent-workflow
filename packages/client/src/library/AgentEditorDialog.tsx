import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import PromptPreview from './PromptPreview';
import type { Catalog, ModelResource, Resource } from '@weave/contracts';
import type { AgentDefinition, LibraryAgent } from '../api/library';
import { api, request } from '../api/index';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import { describeProjectError, errorCode, modelOptionLabel } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';
import {
  AGENT_INPUT_TYPE_OPTIONS,
  AGENT_OUTPUT_KIND_OPTIONS,
  AGENT_TOOL_GROUPS,
  agentFormErrors,
  agentToForm,
  blankAgentForm,
  formatAgentDefaultValue,
  formToAgent,
  newInputRow,
  newOutputRow,
  nextRowKey,
  parseAgentDefaultValue,
  portBaseType,
  toggleToolGroup,
  toolGroupState,
  ungroupedTools,
  type AgentForm,
  type AgentInputFormRow,
  type AgentOutputFormRow,
} from './agentLogic';

export type AgentEditorMode = 'new' | 'edit' | 'copy';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  defaultModelId?: string;
  catalog?: Catalog;
  mode: AgentEditorMode;
  agent?: LibraryAgent;
  existingIds?: string[];
  onClose: () => void;
  onDone: (message: string) => Promise<void> | void;
};

function typeOptions(current: string) {
  const list = AGENT_INPUT_TYPE_OPTIONS;
  if (!current || list.some((option) => option.value === current)) return list;
  return [...list, { value: current, label: current + ' · 自定义类型' }];
}

function copyIdFor(baseId: string, existing: string[]): string {
  const used = new Set(existing);
  const first = baseId + '-copy';
  if (!used.has(first)) return first;
  for (let index = 2; ; index++) {
    const candidate = baseId + '-copy-' + index;
    if (!used.has(candidate)) return candidate;
  }
}

function convertDefaultValue(
  fromType: string,
  toType: string,
  value: string | boolean | undefined,
): string | boolean | undefined {
  if (value === undefined) return undefined;
  const from = portBaseType(fromType);
  const to = portBaseType(toType);
  if (to === 'Boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return undefined;
  }
  if (from === 'Boolean' && typeof value === 'boolean') return undefined;
  try {
    const parsed = parseAgentDefaultValue(fromType, value);
    return formatAgentDefaultValue(toType, parsed);
  } catch {
    return undefined;
  }
}

export default function AgentEditorDialog({
  trigger,
  projectId,
  defaultModelId,
  catalog,
  mode,
  agent,
  existingIds,
  onClose,
  onDone,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const advancedDetails = useRef<HTMLDetailsElement>(null);
  const [initial] = useState(() => {
    const source: AgentDefinition =
      mode === 'new'
        ? { name: '新 Agent', systemPrompt: '' }
        : structuredClone(agent!.value ?? { name: agent!.name, systemPrompt: '' });
    if (mode === 'copy') source.name = (source.name || agent!.name) + ' 副本';
    return {
      base: source,
      form: mode === 'new' ? blankAgentForm() : agentToForm(source),
      id: mode === 'copy' ? copyIdFor(agent!.id, existingIds ?? []) : mode === 'edit' ? agent!.id : '',
    };
  });
  const [base, setBase] = useState<AgentDefinition>(initial.base);
  const [form, setForm] = useState<AgentForm>(initial.form);
  const [agentId, setAgentId] = useState(initial.id);
  const [models, setModels] = useState<Resource<ModelResource>[]>(() => catalog?.models ?? []);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [advancedText, setAdvancedText] = useState(() => JSON.stringify(initial.base, null, 2));
  const [advancedError, setAdvancedError] = useState('');
  const [advancedNotice, setAdvancedNotice] = useState('');
  const [skillItems, setSkillItems] = useState<
    { source: string; id: string; description: string; modelInvocable: boolean; userInvocable: boolean }[]
  >([]);
  const [mcpBindings, setMcpBindings] = useState<
    {
      serverId: string;
      connectionId: string;
      tools: string[];
      configured: boolean;
      enabled: boolean;
      targetOk: boolean;
      grants: Record<string, string>;
    }[]
  >([]);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: nameInput,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  useEffect(() => {
    if (catalog) {
      setModels(catalog.models);
      return;
    }
    let alive = true;
    void api
      .catalog()
      .then((next) => {
        if (alive) setModels(next.models);
      })
      .catch(() => {
        // The editor still works with "use project default model" when models cannot load.
      });
    return () => {
      alive = false;
    };
  }, [catalog]);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      request<{ items: { source: string; id: string; description: string; modelInvocable: boolean; userInvocable: boolean }[] }>(
        'projects/' + encodeURIComponent(projectId) + '/library/skills',
      ),
      request<{
        servers: {
          connectionId: string;
          enabled: boolean;
          fingerprint?: string;
          config: { transport: { type: string } };
        }[];
      }>('mcp/servers'),
      request<{
        id: string;
        value: {
          mcpBindings?: Record<string, { connectionId: string; targetDigest?: string }>;
          mcpGrants?: Record<string, Record<string, string>>;
        };
      }[]>('workspaces'),
    ])
      .then(async ([skills, servers, workspaces]) => {
        if (!alive) return;
        setSkillItems(skills.items);
        const workspace = workspaces.find((row) => row.id === projectId);
        const serverById = new Map(servers.servers.map((server) => [server.connectionId, server]));
        const bindings: typeof mcpBindings = [];
        for (const [serverId, bound] of Object.entries(workspace?.value.mcpBindings ?? {})) {
          let tools: string[] = [];
          try {
            const catalog = await request<{ tools: { rawName: string }[] }>(
              'mcp/servers/' + encodeURIComponent(bound.connectionId) + '/tools',
            );
            tools = catalog.tools.map((tool) => tool.rawName);
          } catch {
            tools = [];
          }
          const server = serverById.get(bound.connectionId);
          const configured = !!server;
          const targetOk =
            configured && !!bound.targetDigest && server?.fingerprint === bound.targetDigest;
          if (alive)
            bindings.push({
              serverId,
              connectionId: bound.connectionId,
              tools,
              configured,
              enabled: configured && server?.enabled === true,
              targetOk,
              grants: { ...(workspace?.value.mcpGrants?.[serverId] ?? {}) },
            });
        }
        if (alive) setMcpBindings(bindings);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [projectId]);

  function updateCapabilities(patch: { skills?: unknown[]; mcp?: unknown[] }) {
    const next = { ...base, ...patch } as AgentDefinition;
    setBase(next);
    setAdvancedText(JSON.stringify(next, null, 2));
  }
  function updateForm(update: (current: AgentForm) => AgentForm) {
    setForm((current) => update(current));
    if (problem) setProblem('');
  }

  function updateInput(key: string, patch: Partial<AgentInputFormRow>) {
    updateForm((current) => ({
      ...current,
      inputs: current.inputs.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    }));
  }

  function updateOutput(key: string, patch: Partial<AgentOutputFormRow>) {
    updateForm((current) => ({
      ...current,
      outputs: current.outputs.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    }));
  }

  function changeInputType(key: string, type: string) {
    updateForm((current) => ({
      ...current,
      inputs: current.inputs.map((row) =>
        row.key === key
          ? {
              ...row,
              type,
              defaultValue: convertDefaultValue(row.type, type, row.defaultValue),
            }
          : row,
      ),
    }));
  }

  function addInput() {
    updateForm((current) => ({
      ...current,
      inputs: [...current.inputs, newInputRow(nextRowKey(current.inputs, 'input'))],
    }));
  }

  function addOutput() {
    updateForm((current) => ({
      ...current,
      outputs: [...current.outputs, newOutputRow(nextRowKey(current.outputs, 'output'))],
    }));
  }

  function previewDefinition(): AgentDefinition {
    try {
      return formToAgent(form, base);
    } catch {
      return base;
    }
  }

  function applyAdvanced() {
    setAdvancedError('');
    setAdvancedNotice('');
    let parsed: unknown;
    try {
      parsed = JSON.parse(advancedText);
    } catch {
      setAdvancedError('JSON 格式错误，请修正后再应用。');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setAdvancedError('完整定义需要是 JSON 对象。');
      return;
    }
    const next = parsed as AgentDefinition;
    setBase(next);
    setForm(agentToForm(next));
    setAdvancedText(JSON.stringify(next, null, 2));
    setAdvancedNotice('已应用高级 JSON；表单已按新定义刷新，保存后生效。');
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const errors = agentFormErrors(form);
    if (errors.length) {
      setProblem(errors.join(' '));
      return;
    }
    if (mode !== 'edit') {
      const id = agentId.trim();
      if (
        id &&
        (id.length > 128 || id === '.' || id === '..' || id.startsWith('.') || /[\\/\0\r\n]/.test(id))
      ) {
        setProblem('角色 ID 不能包含斜杠或换行，不能以点开头，且长度不超过 128。');
        return;
      }
    }
    let value: AgentDefinition;
    try {
      value = formToAgent(form, base);
    } catch (error) {
      setProblem((error as Error).message);
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      if (mode === 'edit' && agent) {
        await projects.saveAgent(projectId, agent.id, {
          value,
          expectedVersion: agent.version,
        });
      } else {
        await projects.createAgent(projectId, {
          value,
          ...(agentId.trim() ? { id: agentId.trim() } : {}),
        });
      }
    } catch (error) {
      const code = errorCode(error);
      const current = (error as { currentVersion?: number }).currentVersion;
      if (code === 'VERSION_CONFLICT') {
        setProblem(
          '版本已发生变化，另一处保存了更新的内容。' +
            (current != null ? `最新版本为 v${current}。` : '') +
            '请关闭后刷新角色库重新编辑。',
        );
      } else if (code === 'AGENT_EXISTS') {
        setProblem('工程里已有相同 ID 的角色，请修改“工程内 ID”后重试。');
      } else if (code === 'NAME_CONFLICT') {
        setProblem('已有同名角色，请修改名称后重试。');
      } else {
        setProblem(describeProjectError(error, 'library'));
      }
      setBusy(false);
      return;
    }
    const message =
      mode === 'edit'
        ? `已保存角色“${value.name}”的新版本。`
        : mode === 'copy'
          ? `已复制角色为“${value.name}”。`
          : `已新建角色“${value.name}”。`;
    try {
      await onDone(message);
    } catch {
      // The role is already saved; a refresh failure can be retried from the library.
    }
    setBusy(false);
    close();
  }

  const title =
    mode === 'edit'
      ? `编辑 Agent · ${agent?.name ?? ''}`
      : mode === 'copy'
        ? `复制 Agent · ${agent?.name ?? ''}`
        : '新建 Agent';
  const description =
    mode === 'edit'
      ? `修改工程角色并保存为新版本；当前版本 v${agent?.version ?? 1}。版本冲突时会提示最新版本。`
      : mode === 'copy'
        ? '基于现有角色创建独立的工程副本；保存后原角色和其他副本不受影响。'
        : '创建一个工程专属 Agent，可配置模型、提示词、工具、外部输入和命名输出。';
  const defaultModel = models.find((model) => model.id === defaultModelId);
  const extraTools = ungroupedTools(form.tools);
  const optionalTools = Array.isArray(base.optionalTools) ? base.optionalTools : [];
  const modelMissing = !!form.model && !models.some((model) => model.id === form.model);

  function defaultControl(row: AgentInputFormRow, index: number) {
    const type = portBaseType(row.type);
    const aria = `输入 ${index + 1} 默认值`;
    const current = row.defaultValue;
    if (type === 'Boolean') {
      const value = current === undefined ? '' : current === true || current === 'true' ? 'true' : 'false';
      return (
        <select
          aria-label={aria}
          value={value}
          disabled={busy}
          onChange={(event) =>
            updateInput(row.key, {
              defaultValue: event.target.value === '' ? undefined : event.target.value === 'true',
            })
          }
        >
          <option value="">未设置</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }
    const value = typeof current === 'string' ? current : current === undefined ? '' : String(current);
    if (type === 'JSON' || !['String', 'Number', 'File', 'Directory'].includes(type)) {
      return (
        <textarea
          aria-label={aria}
          rows={2}
          spellCheck={false}
          className="code-field"
          value={value}
          disabled={busy}
          placeholder="JSON 值；留空表示无默认值"
          onChange={(event) =>
            updateInput(row.key, {
              defaultValue: event.target.value === '' ? undefined : event.target.value,
            })
          }
        />
      );
    }
    return (
      <input
        aria-label={aria}
        type={type === 'Number' ? 'number' : 'text'}
        value={value}
        disabled={busy}
        placeholder={
          type === 'File' ? '默认文件路径' : type === 'Directory' ? '默认目录路径' : '留空表示无默认值'
        }
        onChange={(event) =>
          updateInput(row.key, {
            defaultValue: event.target.value === '' ? undefined : event.target.value,
          })
        }
      />
    );
  }

  return (
    <>
      <dialog
        ref={dialog}
        className="proj-dialog agent-editor-dialog"
        aria-labelledby="agent-editor-title"
        onCancel={onCancel}
      >
        <form className="proj-dialog-layout" onSubmit={submit} noValidate>
          <header className="proj-dialog-head">
            <h2 id="agent-editor-title">{title}</h2>
            <p>{description}</p>
          </header>
          <div className="proj-dialog-body">
            {problem && (
              <p className="proj-alert" role="alert">
                {problem}
              </p>
            )}
            <section className="agent-form-section" aria-labelledby="agent-editor-basic">
              <h3 id="agent-editor-basic">基本信息</h3>
              <div className="agent-form-grid">
                {mode === 'edit' ? (
                  <div className="proj-field">
                    <span className="proj-label">工程内 ID</span>
                    <code className="lib-code">{agent?.id}</code>
                    <small>保存会为这个角色创建新版本，节点引用默认跟随最新版本。</small>
                  </div>
                ) : (
                  <div className="proj-field">
                    <label className="proj-label" htmlFor="agent-editor-id">
                      工程内 ID
                    </label>
                    <input
                      id="agent-editor-id"
                      value={agentId}
                      disabled={busy}
                      autoComplete="off"
                      placeholder="留空自动生成；也可填写语义化 ID"
                      onChange={(event) => {
                        setAgentId(event.target.value);
                        if (problem) setProblem('');
                      }}
                    />
                    <small>工作流通过该 ID 引用角色；不能包含斜杠或换行。</small>
                  </div>
                )}
                <div className="proj-field">
                  <label className="proj-label" htmlFor="agent-editor-name">
                    名称 <span className="proj-required">必填</span>
                  </label>
                  <input
                    ref={nameInput}
                    id="agent-editor-name"
                    value={form.name}
                    disabled={busy}
                    autoComplete="off"
                    onChange={(event) =>
                      updateForm((current) => ({ ...current, name: event.target.value }))
                    }
                  />
                </div>
                <div className="proj-field agent-form-wide">
                  <label className="proj-label" htmlFor="agent-editor-description">
                    说明
                  </label>
                  <input
                    id="agent-editor-description"
                    value={form.description}
                    disabled={busy}
                    autoComplete="off"
                    placeholder="这个角色负责什么；会显示在角色库和节点说明中。"
                    onChange={(event) =>
                      updateForm((current) => ({ ...current, description: event.target.value }))
                    }
                  />
                </div>
                <div className="proj-field">
                  <label className="proj-label" htmlFor="agent-editor-model">
                    模型
                  </label>
                  <select
                    id="agent-editor-model"
                    value={form.model}
                    disabled={busy}
                    onChange={(event) =>
                      updateForm((current) => ({ ...current, model: event.target.value }))
                    }
                  >
                    <option value="">
                      使用工程默认模型
                      {defaultModel ? '（' + modelOptionLabel(defaultModel) + '）' : ''}
                    </option>
                    {models.map((model) => (
                      <option key={model.id} value={model.id}>
                        {modelOptionLabel(model)}
                      </option>
                    ))}
                    {modelMissing && <option value={form.model}>{form.model}（当前模型库不可用）</option>}
                  </select>
                  <small>模型能请求的工具仍受当前工程授权约束。</small>
                </div>
                <div className="proj-field">
                  <label className="proj-label" htmlFor="agent-editor-steps">
                    最大步骤
                  </label>
                  <input
                    id="agent-editor-steps"
                    type="number"
                    min={1}
                    step={1}
                    value={form.maxSteps}
                    disabled={busy}
                    placeholder="留空使用默认步数"
                    onChange={(event) =>
                      updateForm((current) => ({ ...current, maxSteps: event.target.value }))
                    }
                  />
                  <small>限制模型推理与工具调用循环的最大步数；留空使用默认值。</small>
                </div>
                <div className="proj-field agent-form-wide">
                  <label className="proj-label" htmlFor="agent-editor-prompt">
                    系统提示词 <span className="proj-required">必填</span>
                  </label>
                  <textarea
                    id="agent-editor-prompt"
                    rows={8}
                    value={form.systemPrompt}
                    disabled={busy}
                    placeholder="描述角色职责、工作方式、输出要求与约束。"
                    onChange={(event) =>
                      updateForm((current) => ({
                        ...current,
                        systemPrompt: event.target.value,
                      }))
                    }
                  />
                  <small>提示词是角色核心；模型请求、工具调用与结束判断沿用现有 Agent 核心。</small>
                  {agentFormErrors(form).length === 0 && (
                    <PromptPreview projectId={projectId} value={{ definition: formToAgent(form, base) }} />
                  )}
                </div>
              </div>
            </section>

            <section className="agent-form-section" aria-labelledby="agent-editor-tools">
              <h3 id="agent-editor-tools">工具组</h3>
              <p className="proj-hint">
                模型能请求的工具仍受当前工程授权约束；未获授权的调用会被拒绝。Agent
                管理能力随群聊/执行模块生效。
              </p>
              <div className="agent-tool-grid">
                {AGENT_TOOL_GROUPS.map((group) => {
                  const state = toolGroupState(form.tools, group);
                  return (
                    <label className="agent-tool-choice" key={group.id}>
                      <input
                        type="checkbox"
                        checked={state === 'all'}
                        disabled={busy}
                        ref={(element) => {
                          if (element) element.indeterminate = state === 'partial';
                        }}
                        onChange={(event) =>
                          updateForm((current) => ({
                            ...current,
                            tools: toggleToolGroup(current.tools, group, event.target.checked),
                          }))
                        }
                      />
                      <span>
                        <strong>{group.label}</strong>
                        <small>{group.tools.join(' · ')}</small>
                      </span>
                    </label>
                  );
                })}
                <label className="agent-tool-choice">
                  <input
                    type="checkbox"
                    checked={form.agentManage}
                    disabled={busy}
                    onChange={(event) =>
                      updateForm((current) => ({
                        ...current,
                        agentManage: event.target.checked,
                      }))
                    }
                  />
                  <span>
                    <strong>Agent 管理</strong>
                    <small>agentManage：管理子 Agent 的能力，随群聊/执行模块生效。</small>
                  </span>
                </label>
                <label className="agent-tool-choice">
                  <input
                    type="checkbox"
                    checked={form.graphEdit}
                    disabled={busy}
                    onChange={(event) =>
                      updateForm((current) => ({
                        ...current,
                        graphEdit: event.target.checked,
                      }))
                    }
                  />
                  <span>
                    <strong>图编辑</strong>
                    <small>graphEdit：编辑当前子图的能力，随动态执行模块生效。</small>
                  </span>
                </label>
              </div>
              {(extraTools.length > 0 || optionalTools.length > 0) && (
                <p className="proj-hint">
                  {extraTools.length > 0 && <>保留的未归组工具：{extraTools.join('、')}。</>}
                  {optionalTools.length > 0 && (
                    <> 可选工具 optionalTools：{optionalTools.join('、')}（可在高级 JSON 中编辑）。</>
                  )}
                </p>
              )}
            </section>

            <section className="agent-form-section" aria-labelledby="agent-editor-capabilities">
              <h3 id="agent-editor-capabilities">能力配置</h3>
              <p className="proj-hint">
                角色只保存显式选择的技能与 MCP 工具；工程授权与本机连接分别管理。未授权的绑定可保存为草稿，运行前预览会给出提示。
              </p>
              <h4>技能</h4>
              {((base as any).skills ?? []).map((skill: any, index: number) => (
                <div className="agent-row" key={'skill-' + index}>
                  <div className="agent-row-head">
                    <strong>技能 {index + 1}</strong>
                    <button
                      type="button"
                      className="proj-btn danger"
                      onClick={() =>
                        updateCapabilities({
                          skills: ((base as any).skills ?? []).filter((_: unknown, i: number) => i !== index),
                        })
                      }
                    >
                      移除
                    </button>
                  </div>
                  <label className="proj-field">
                    <span>来源与名称</span>
                    <select
                      value={skill.source + '|' + skill.id}
                      onChange={(event) => {
                        const [source, id] = event.target.value.split('|');
                        const item = skillItems.find(
                          (entry) => entry.source === source && entry.id === id,
                        );
                        const next = [...(((base as any).skills ?? []) as any[])];
                        let mode = next[index].mode;
                        // 元数据禁止的模式不能继续保留：切换技能后自动落到仍允许的调用方式。
                        if (item && mode !== 'manual' && !item.modelInvocable) mode = 'manual';
                        if (item && mode === 'manual' && !item.userInvocable && item.modelInvocable)
                          mode = 'auto';
                        next[index] = { ...next[index], source, id, mode };
                        updateCapabilities({ skills: next });
                      }}
                    >
                      {!skillItems.some((item) => item.source === skill.source && item.id === skill.id) && (
                        <option value={skill.source + '|' + skill.id}>{skill.source}/{skill.id}（缺失）</option>
                      )}
                      {skillItems.map((item) => (
                        <option key={item.source + '/' + item.id} value={item.source + '|' + item.id}>
                          {item.source}/{item.id} · {item.description}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="proj-field">
                    <span>调用方式</span>
                    <select
                      value={skill.mode}
                      onChange={(event) => {
                        const next = [...(((base as any).skills ?? []) as any[])];
                        next[index] = { ...next[index], mode: event.target.value };
                        updateCapabilities({ skills: next });
                      }}
                    >
                      <option
                        value="auto"
                        disabled={
                          skillItems.find(
                            (item) => item.source === skill.source && item.id === skill.id,
                          )?.modelInvocable === false
                        }
                      >
                        自动调用（模型按需加载）
                      </option>
                      <option
                        value="always"
                        disabled={
                          skillItems.find(
                            (item) => item.source === skill.source && item.id === skill.id,
                          )?.modelInvocable === false
                        }
                      >
                        固定加载
                      </option>
                      <option
                        value="manual"
                        disabled={
                          skillItems.find(
                            (item) => item.source === skill.source && item.id === skill.id,
                          )?.userInvocable === false
                        }
                      >
                        仅用户显式选择
                      </option>
                    </select>
                  </label>
                  <p className="proj-hint">
                    {(() => {
                      const item = skillItems.find(
                        (entry) => entry.source === skill.source && entry.id === skill.id,
                      );
                      if (!item) return '技能当前不可用，保存后运行前需要修复。';
                      const reasons: string[] = [];
                      if (!item.modelInvocable) reasons.push('禁止模型调用');
                      if (!item.userInvocable) reasons.push('禁止用户调用');
                      return reasons.length ? '元数据限制：' + reasons.join('、') : '';
                    })()}
                  </p>
                  <label className="run-field run-choice">
                    <input
                      type="checkbox"
                      checked={skill.required === true}
                      onChange={(event) => {
                        const next = [...(((base as any).skills ?? []) as any[])];
                        next[index] = { ...next[index], required: event.target.checked };
                        updateCapabilities({ skills: next });
                      }}
                    />
                    <span>必需（不可用时阻止启动）</span>
                  </label>
                </div>
              ))}
              <button
                type="button"
                className="proj-btn"
                disabled={skillItems.every((item) =>
                  ((base as any).skills ?? []).some(
                    (skill: any) => skill.source === item.source && skill.id === item.id,
                  ),
                )}
                onClick={() => {
                  const used = new Set(
                    (((base as any).skills ?? []) as any[]).map((skill) => skill.source + '|' + skill.id),
                  );
                  const first = skillItems.find((item) => !used.has(item.source + '|' + item.id));
                  if (!first) return;
                  updateCapabilities({
                    skills: [
                      ...(((base as any).skills ?? []) as any[]),
                      {
                        source: first.source,
                        id: first.id,
                        mode: first.modelInvocable ? 'auto' : 'manual',
                        required: false,
                      },
                    ],
                  });
                }}
              >
                添加技能
              </button>
              <h4>MCP 工具</h4>
              {((base as any).mcp ?? []).map((binding: any, index: number) => {
                const info = mcpBindings.find((item) => item.serverId === binding.serverId);
                const selectedTools: string[] = Array.isArray(binding.tools) ? binding.tools : [];
                const catalogTools = info?.tools ?? [];
                const missingTools = selectedTools.filter((tool) => !catalogTools.includes(tool));
                const toolRows = catalogTools.map((tool) => {
                  const reasons: string[] = [];
                  if (!info) reasons.push('服务未在当前工程绑定');
                  else {
                    if (!info.configured) reasons.push('本机缺少服务配置');
                    if (info.configured && !info.enabled) reasons.push('服务已停用');
                    if (info.configured && !info.targetOk) reasons.push('工程绑定目标与本机配置不一致');
                    if ((info.grants[tool] ?? 'deny') === 'deny') reasons.push('未授权');
                  }
                  return { tool, reasons };
                });
                const forbidden = [
                  ...toolRows
                    .filter((row) => row.reasons.length > 0)
                    .map((row) => row.tool + '（' + row.reasons.join('、') + '）'),
                  ...missingTools.map((tool) => tool + '（不在最新目录）'),
                ];
                const loadingLabel =
                  binding.loading === 'direct'
                    ? '首轮直接加载'
                    : binding.loading === 'on-demand'
                      ? '按需加载'
                      : '继承服务配置';
                return (
                  <div className="agent-row" key={'mcp-' + index}>
                    <div className="agent-row-head">
                      <strong>MCP 绑定 {index + 1}</strong>
                      <button
                        type="button"
                        className="proj-btn danger"
                        onClick={() =>
                          updateCapabilities({
                            mcp: ((base as any).mcp ?? []).filter((_: unknown, i: number) => i !== index),
                          })
                        }
                      >
                        移除
                      </button>
                    </div>
                    <label className="proj-field">
                      <span>工程服务别名</span>
                      <select
                        value={binding.serverId}
                        onChange={(event) => {
                          const next = [...(((base as any).mcp ?? []) as any[])];
                          next[index] = { ...next[index], serverId: event.target.value };
                          updateCapabilities({ mcp: next });
                        }}
                      >
                        {!mcpBindings.some((item) => item.serverId === binding.serverId) && (
                          <option value={binding.serverId}>{binding.serverId}（未绑定）</option>
                        )}
                        {mcpBindings.map((item) => (
                          <option key={item.serverId} value={item.serverId}>{item.serverId}</option>
                        ))}
                      </select>
                    </label>
                    <p className="lib-hint">
                      已选 {selectedTools.length} 项 / 目录 {catalogTools.length} 项 · 加载方式 {loadingLabel} ·{' '}
                      {binding.required === true ? '必需' : '可选'} ·{' '}
                      {!info
                        ? '服务未绑定当前工程'
                        : !info.configured
                          ? '本机缺少服务配置'
                          : info.enabled
                            ? '服务已启用'
                            : '服务已停用'}
                    </p>
                    {forbidden.length > 0 && (
                      <p className="proj-alert">
                        禁止项：{forbidden.join('；')}。仍可保存为草稿；运行前预览会提示缺失或未授权。
                      </p>
                    )}
                    <div className="lib-hint">
                      {catalogTools.map((tool) => {
                        const grant = info?.grants[tool] ?? 'deny';
                        const status = !info
                          ? '服务未绑定'
                          : !info.configured
                            ? '缺少配置'
                            : !info.enabled
                              ? '服务已停用'
                              : !info.targetOk
                                ? '目标不一致'
                                : grant === 'deny'
                                  ? '未授权'
                                  : '已授权：' + (grant === 'ask' ? '每次询问' : '允许');
                        return (
                          <label key={tool} className="run-field run-choice">
                            <input
                              type="checkbox"
                              checked={selectedTools.includes(tool)}
                              onChange={(event) => {
                                const next = [...(((base as any).mcp ?? []) as any[])];
                                const tools = new Set<string>(next[index].tools ?? []);
                                if (event.target.checked) tools.add(tool);
                                else tools.delete(tool);
                                next[index] = { ...next[index], tools: [...tools] };
                                updateCapabilities({ mcp: next });
                              }}
                            />
                            <span>
                              {tool} <small>{status}</small>
                            </span>
                          </label>
                        );
                      })}
                      {!catalogTools.length && (
                        <p className="proj-hint">
                          该服务没有缓存的工具目录；请先在“MCP 服务”中启用并刷新目录，或保存为草稿后修复。
                        </p>
                      )}
                    </div>
                    {missingTools.length > 0 && (
                      <p className="proj-hint">已选但不在最新目录：{missingTools.join('、')}</p>
                    )}
                    <label className="proj-field">
                      <span>加载方式</span>
                      <select
                        value={binding.loading ?? ''}
                        onChange={(event) => {
                          const next = [...(((base as any).mcp ?? []) as any[])];
                          next[index] = {
                            ...next[index],
                            ...(event.target.value ? { loading: event.target.value } : { loading: undefined }),
                          };
                          updateCapabilities({ mcp: next });
                        }}
                      >
                        <option value="">继承服务配置</option>
                        <option value="direct">首轮直接加载</option>
                        <option value="on-demand">按需加载</option>
                      </select>
                    </label>
                    <label className="run-field run-choice">
                      <input
                        type="checkbox"
                        checked={binding.required === true}
                        onChange={(event) => {
                          const next = [...(((base as any).mcp ?? []) as any[])];
                          next[index] = { ...next[index], required: event.target.checked };
                          updateCapabilities({ mcp: next });
                        }}
                      />
                      <span>必需（工具不可用或未授权时阻止启动）</span>
                    </label>
                  </div>
                );
              })}
              <button
                type="button"
                className="proj-btn"
                disabled={mcpBindings.every((item) =>
                  ((base as any).mcp ?? []).some((binding: any) => binding.serverId === item.serverId),
                )}
                onClick={() => {
                  const used = new Set(
                    (((base as any).mcp ?? []) as any[]).map((binding) => binding.serverId),
                  );
                  const first = mcpBindings.find((item) => !used.has(item.serverId));
                  if (!first) return;
                  updateCapabilities({
                    mcp: [
                      ...(((base as any).mcp ?? []) as any[]),
                      { serverId: first.serverId, tools: [], loading: 'on-demand', required: false },
                    ],
                  });
                }}
              >
                添加 MCP 绑定
              </button>
            </section>

            <section className="agent-form-section" aria-labelledby="agent-editor-inputs">
              <header className="agent-section-head">
                <h3 id="agent-editor-inputs">外部输入</h3>
                <button type="button" className="proj-btn" disabled={busy} onClick={addInput}>
                  <Icon name="plus-lg" size={12} /> 添加输入
                </button>
              </header>
              <p className="proj-hint">
                有自定义输入时不再提供默认 task 端口；未定义任何输入时默认暴露 task（String
                必填）。可选输入（非必填或带默认值）端口以 ? 标记。
              </p>
              {form.inputs.map((row, index) => (
                <div className="agent-row" key={row.key}>
                  <div className="agent-row-head">
                    <strong>输入 {index + 1}</strong>
                    <button
                      type="button"
                      className="proj-btn danger"
                      disabled={busy}
                      aria-label={`删除输入 ${index + 1}`}
                      onClick={() =>
                        updateForm((current) => ({
                          ...current,
                          inputs: current.inputs.filter((item) => item.key !== row.key),
                        }))
                      }
                    >
                      <Icon name="trash3" size={12} /> 删除
                    </button>
                  </div>
                  <div className="agent-row-grid">
                    <label className="proj-field">
                      <span className="proj-label">名称</span>
                      <input
                        aria-label={`输入 ${index + 1} 名称`}
                        value={row.name}
                        disabled={busy}
                        autoComplete="off"
                        placeholder="例如 task、modulePath"
                        onChange={(event) => updateInput(row.key, { name: event.target.value })}
                      />
                    </label>
                    <label className="proj-field">
                      <span className="proj-label">类型</span>
                      <select
                        aria-label={`输入 ${index + 1} 类型`}
                        value={row.type}
                        disabled={busy}
                        onChange={(event) => changeInputType(row.key, event.target.value)}
                      >
                        {typeOptions(row.type).map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="proj-check agent-row-check">
                      <input
                        type="checkbox"
                        aria-label={`输入 ${index + 1} 必填`}
                        checked={row.required}
                        disabled={busy}
                        onChange={(event) => updateInput(row.key, { required: event.target.checked })}
                      />
                      必填
                    </label>
                    <label className="proj-field agent-row-wide">
                      <span className="proj-label">说明</span>
                      <input
                        aria-label={`输入 ${index + 1} 说明`}
                        value={row.description}
                        disabled={busy}
                        autoComplete="off"
                        placeholder="显示在节点端口中"
                        onChange={(event) => updateInput(row.key, { description: event.target.value })}
                      />
                    </label>
                    <label className="proj-field agent-row-wide">
                      <span className="proj-label">
                        默认值 <small>可选；留空表示无默认值</small>
                      </span>
                      {defaultControl(row, index)}
                    </label>
                  </div>
                </div>
              ))}
              {!form.inputs.length && (
                <p className="proj-hint">当前没有自定义输入，工作流中会显示默认 task 输入端口。</p>
              )}
            </section>

            <section className="agent-form-section" aria-labelledby="agent-editor-outputs">
              <header className="agent-section-head">
                <h3 id="agent-editor-outputs">命名输出</h3>
                <button type="button" className="proj-btn" disabled={busy} onClick={addOutput}>
                  <Icon name="plus-lg" size={12} /> 添加输出
                </button>
              </header>
              <p className="proj-hint">
                最终回复固定为 text 输出，通用数据输出 data 也已占用；自定义输出不能使用这两个名称。
                正式成果由 Agent 在结束工具 <code>finish_task({'{outputs: ...}'})</code>{' '}
                中提交；未提交的必填输出会在工作流运行时显示缺项。
              </p>
              {form.outputs.map((row, index) => (
                <div className="agent-row" key={row.key}>
                  <div className="agent-row-head">
                    <strong>输出 {index + 1}</strong>
                    <button
                      type="button"
                      className="proj-btn danger"
                      disabled={busy}
                      aria-label={`删除输出 ${index + 1}`}
                      onClick={() =>
                        updateForm((current) => ({
                          ...current,
                          outputs: current.outputs.filter((item) => item.key !== row.key),
                        }))
                      }
                    >
                      <Icon name="trash3" size={12} /> 删除
                    </button>
                  </div>
                  <div className="agent-row-grid agent-row-grid-output">
                    <label className="proj-field">
                      <span className="proj-label">名称</span>
                      <input
                        aria-label={`输出 ${index + 1} 名称`}
                        value={row.name}
                        disabled={busy}
                        autoComplete="off"
                        placeholder="例如 verdict、files"
                        onChange={(event) => updateOutput(row.key, { name: event.target.value })}
                      />
                    </label>
                    <label className="proj-field">
                      <span className="proj-label">类型</span>
                      <select
                        aria-label={`输出 ${index + 1} 类型`}
                        value={row.type}
                        disabled={busy}
                        onChange={(event) => updateOutput(row.key, { type: event.target.value })}
                      >
                        {typeOptions(row.type).map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="proj-field">
                      <span className="proj-label">种类</span>
                      <select
                        aria-label={`输出 ${index + 1} 种类`}
                        value={row.kind}
                        disabled={busy}
                        onChange={(event) => updateOutput(row.key, { kind: event.target.value })}
                      >
                        <option value="">默认（不指定）</option>
                        {AGENT_OUTPUT_KIND_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="proj-check agent-row-check">
                      <input
                        type="checkbox"
                        aria-label={`输出 ${index + 1} 必填`}
                        checked={row.required}
                        disabled={busy}
                        onChange={(event) => updateOutput(row.key, { required: event.target.checked })}
                      />
                      必填
                    </label>
                    <label className="proj-field agent-row-wide">
                      <span className="proj-label">说明</span>
                      <input
                        aria-label={`输出 ${index + 1} 说明`}
                        value={row.description}
                        disabled={busy}
                        autoComplete="off"
                        placeholder="说明成果内容与核对方式"
                        onChange={(event) => updateOutput(row.key, { description: event.target.value })}
                      />
                    </label>
                  </div>
                </div>
              ))}
              {!form.outputs.length && (
                <p className="proj-hint">
                  当前没有自定义输出，工作流中只显示最终回复 text（String）和通用 data（JSON）端口。
                </p>
              )}
            </section>

            <details className="advanced agent-advanced" ref={advancedDetails}>
              <summary
                onClick={() => {
                  // Refresh when opening, before the browser toggles the element. Doing this
                  // in the click keeps user edits from racing an async `toggle` event.
                  if (advancedDetails.current?.open) return;
                  setAdvancedText(JSON.stringify(previewDefinition(), null, 2));
                  setAdvancedError('');
                  setAdvancedNotice('');
                }}
              >
                高级 JSON（查看/应用完整定义）
              </summary>
              <p className="proj-hint">
                用于保留或编辑表单未暴露的字段，例如
                optionalTools、enableFinishTask、maxOutput、temperature、parallel、resultBudget、tags。
                表单编辑会保留原定义中的未知字段；应用 JSON 后表单按新定义刷新。
              </p>
              {advancedError && (
                <p className="proj-alert" role="alert">
                  {advancedError}
                </p>
              )}
              {advancedNotice && (
                <p className="proj-notice" role="status">
                  {advancedNotice}
                </p>
              )}
              <textarea
                aria-label="Agent 完整定义 JSON"
                className="code-field"
                rows={14}
                spellCheck={false}
                value={advancedText}
                disabled={busy}
                onChange={(event) => {
                  setAdvancedText(event.target.value);
                  if (advancedError) setAdvancedError('');
                  if (advancedNotice) setAdvancedNotice('');
                }}
              />
              <div className="row">
                <button type="button" className="proj-btn" disabled={busy} onClick={applyAdvanced}>
                  应用 JSON
                </button>
                <button
                  type="button"
                  className="proj-btn"
                  disabled={busy}
                  onClick={() => {
                    setAdvancedText(JSON.stringify(previewDefinition(), null, 2));
                    setAdvancedError('');
                    setAdvancedNotice('');
                  }}
                >
                  读取当前表单
                </button>
              </div>
            </details>
          </div>
          <footer className="proj-dialog-foot">
            <p className="proj-foot-status" role="status">
              {busy ? '正在保存角色…' : ''}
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
              {busy
                ? '正在保存…'
                : mode === 'edit'
                  ? '保存版本'
                  : mode === 'copy'
                    ? '保存副本'
                    : '创建角色'}
            </button>
          </footer>
        </form>
      </dialog>
    </>
  );
}
