import AgentCanvas from './AgentCanvas';
import { saveCanvasMemory, useCanvasMemory } from '../workflow/viewport';
import { copyPart, installPart, type PartDraft, connectedDraft, partsFor, placeParts, skillKey } from './agentAssembly';
import { useSuccessToast } from '../primitives/SuccessToasts';
import { useEffect, useRef, useState } from 'react';
import PromptPreview from './PromptPreview';
import type { Catalog, ModelResource, Resource } from '@weave/contracts';
import type { AgentDefinition, LibraryAgent } from '../api/library';
import { api, request } from '../api/index';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import { describeProjectError, errorCode, modelOptionLabel } from '../projects/logic';
import { CardPanel, NodeDirectory, type DirectoryItem } from '../projects/CardPanel';
import {
  AGENT_TOOL_GROUPS,
  agentFormErrors,
  agentToForm,
  blankAgentForm,
  formToAgent,
  toggleToolGroup,
  toolGroupState,
  ungroupedTools,
  type AgentForm,
} from './agentLogic';

export type AgentEditorMode = 'new' | 'edit' | 'copy';

type Props = {
  hidden: boolean;
  projectId: string;
  defaultModelId?: string;
  catalog?: Catalog;
  mode: AgentEditorMode;
  agent?: LibraryAgent;
  existingIds?: string[];
  onClose: () => void;
  onDone: (message: string) => Promise<void> | void;
};

function copyIdFor(baseId: string, existing: string[]): string {
  const used = new Set(existing);
  const first = baseId + '-copy';
  if (!used.has(first)) return first;
  for (let index = 2; ; index++) {
    const candidate = baseId + '-copy-' + index;
    if (!used.has(candidate)) return candidate;
  }
}

export default function AgentEditor({
  hidden,
  projectId,
  defaultModelId,
  catalog,
  mode,
  agent,
  existingIds,
  onClose,
  onDone,
}: Props) {
  const panelRef = useRef<HTMLElement>(null);
  const frame = (id: string) => 'agent:' + JSON.stringify([projectId, id]);
  const { memory } = useCanvasMemory(mode === 'edit' && agent ? frame(agent.id) : undefined);
  const viewport = useRef(memory.viewport);
  const advancedDetails = useRef<HTMLDetailsElement>(null);
  const [initial] = useState(() => {
    const source: AgentDefinition =
      mode === 'new'
        ? { name: '新 Agent', systemPrompt: '' }
        : structuredClone(agent!.value ?? { name: agent!.name, systemPrompt: '' });
    if (mode === 'copy') source.name = (source.name || agent!.name) + ' 副本';
    const { layout, ...base } = source;
    return {
      layout,
      base,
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
  const notify = useSuccessToast();
  const [skillItems, setSkillItems] = useState<
    {
      source: string;
      id: string;
      description: string;
      modelInvocable: boolean;
      userInvocable: boolean;
    }[]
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
  const [folded, setFolded] = useState<string[]>([]);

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
      request<{
        items: {
          source: string;
          id: string;
          description: string;
          modelInvocable: boolean;
          userInvocable: boolean;
        }[];
      }>('projects/' + encodeURIComponent(projectId) + '/library/skills'),
      request<{
        servers: {
          connectionId: string;
          enabled: boolean;
          fingerprint?: string;
          config: { transport: { type: string } };
        }[];
      }>('mcp/servers'),
      request<
        {
          id: string;
          value: {
            mcpBindings?: Record<string, { connectionId: string; targetDigest?: string }>;
            mcpGrants?: Record<string, Record<string, string>>;
          };
        }[]
      >('workspaces'),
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
          const targetOk = configured && !!bound.targetDigest && server?.fingerprint === bound.targetDigest;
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

  const [positions, setPositions] = useState(() =>
    placeParts(partsFor(initial.form, initial.base, ''), initial.layout),
  );
  const [selected, setSelected] = useState('');
  const [tab, setTab] = useState<'nodes' | 'properties' | 'preview'>('nodes');
  const [open, setOpen] = useState(false);
  const [detached, setDetached] = useState(new Set<string>());
  const [copies, setCopies] = useState<Record<string, PartDraft>>({});
  const [removed, setRemoved] = useState<string[]>([]);
  const copy = copies[selected];
  const active = connectedDraft(form, base, new Set([...detached, ...removed]));
  function discardCopy(id: string) {
    setCopies(prev => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }
  function restore(id: string) {
    setRemoved(prev => prev.filter(key => key !== id));
  }
  function select(id: string) {
    setSelected(id);
    if (!id) {
      setTab('nodes');
      return;
    }
    setTab('properties');
    setOpen(true);
  }
  function connect(id: string, enabled: boolean) {
    const incoming = copies[id];
    if (incoming && enabled) {
      const key = incoming.key;
      const next = installPart(form, base, incoming);
      const original = parts.some(p => p.id === key);
      if (original) setCopies(prev => ({ ...prev, [id]: copyPart(key, form, base) }));
      else discardCopy(id);
      setPositions(prev => ({ ...prev, [key]: layout[id], [id]: layout[key] }));
      restore(key);
      setForm(next.form);
      setBase(next.base);
      setAdvancedText(JSON.stringify(next.base, null, 2));
      select(key);
    }
    const target = incoming?.key ?? id;
    setDetached((prev) => {
      const next = new Set(prev);
      if (enabled) next.delete(target);
      else next.add(target);
      return next;
    });
    setProblem('');
  }
  function renamePart(id: string) {
    if (copy) {
      setCopies(prev => ({ ...prev, [selected]: { ...prev[selected], key: id } }));
      return;
    }
    setPositions(prev => ({ ...prev, [id]: prev[selected] }));
    if (detached.has(selected)) {
      connect(selected, true);
      connect(id, false);
    }
    select(id);
  }
  function updateCapabilities(patch: { skills?: unknown[]; mcp?: unknown[] }) {
    const next = { ...base, ...patch } as AgentDefinition;
    setBase(next);
    setAdvancedText(JSON.stringify(next, null, 2));
  }
  function updateForm(update: (current: AgentForm) => AgentForm) {
    setForm((current) => update(current));
    if (problem) setProblem('');
  }

  function previewDefinition() {
    return formToAgent(active.form, active.base);
  }

  function applyAdvanced() {
    setAdvancedError('');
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
    if (['graphEdit', 'inputs', 'outputs'].some((key) => Object.hasOwn(parsed as object, key))) {
      setAdvancedError('角色定义不支持图编辑或自定义端口，请在画布上设置节点输入。');
      return;
    }
    const next = parsed as AgentDefinition;
    if (
      (next.skills !== undefined &&
        (!Array.isArray(next.skills) ||
          next.skills.some((s) => !s || typeof s.id !== 'string' || typeof s.source !== 'string') ||
          new Set(next.skills.map(skillKey)).size !== next.skills.length)) ||
      (next.mcp !== undefined &&
        (!Array.isArray(next.mcp) ||
          next.mcp.some((b) => !b || typeof b.serverId !== 'string' || !Array.isArray(b.tools)) ||
          new Set(next.mcp.map((b) => b.serverId)).size !== next.mcp.length))
    ) {
      setAdvancedError('请检查技能与 MCP 绑定的格式，不能重复绑定。');
      return;
    }
    delete next.layout;
    setBase(next);
    setDetached(new Set());
    setCopies({});
    setRemoved([]);
    setSelected('role');
    setForm(agentToForm(next));
    setAdvancedText(JSON.stringify(next, null, 2));
    notify('已应用高级 JSON；画布已按新定义刷新，保存后生效。');
  }

  async function submit() {
    if (busy) return;
    const errors = agentFormErrors(active.form);
    if (removed.includes('prompt')) {
      setTab('nodes');
      setOpen(true);
      setProblem('请添加系统提示词。');
      return;
    }
    if (detached.has('prompt')) {
      select('prompt');
      setProblem('请重新接入系统提示词。');
      return;
    }
    if (errors.length) {
      select(!active.form.name.trim() ? 'role' : !active.form.systemPrompt.trim() ? 'prompt' : 'steps');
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
      value = previewDefinition();
      value.layout = placeParts(partsFor(active.form, active.base, ''), layout);
    } catch (error) {
      setProblem((error as Error).message);
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      const saved = mode === 'edit' && agent
        ? await projects.saveAgent(projectId, agent.id, { value, expectedVersion: agent.version })
        : await projects.createAgent(projectId, {
            value,
            ...(agentId.trim() ? { id: agentId.trim() } : {}),
          });
      saveCanvasMemory(frame(saved.id), { viewport: viewport.current });
    } catch (error) {
      const code = errorCode(error);
      const current = (error as { currentVersion?: number }).currentVersion;
      if (code === 'VERSION_CONFLICT') {
        setProblem('当前定义已发生变化，另一处保存了更新的内容。' + '请关闭后刷新角色库重新编辑。');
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
        ? `已保存角色“${value.name}”的当前定义。`
        : mode === 'copy'
          ? `已复制角色为“${value.name}”。`
          : `已新建角色“${value.name}”。`;
    try {
      await onDone(message);
    } catch {
      // The role is already saved; a refresh failure can be retried from the library.
    }
    setBusy(false);
    onClose();
  }

  const title =
    mode === 'edit'
      ? `编辑 Agent · ${agent?.name ?? ''}`
      : mode === 'copy'
        ? `复制 Agent · ${agent?.name ?? ''}`
        : '新建 Agent';

  const defaultModel = models.find((model) => model.id === defaultModelId);
  const extraTools = ungroupedTools(form.tools);
  const optionalTools = Array.isArray(base.optionalTools) ? base.optionalTools : [];
  const propertyForm = copy?.form ?? form;
  const propertyBase = copy?.base ?? base;
  const propertyKey = copy?.key ?? selected;
  function editForm(update: (current: AgentForm) => AgentForm) {
    if (!copy) return updateForm(update);
    setCopies(prev => ({ ...prev, [selected]: { ...copy, form: update(copy.form) } }));
  }
  function editCapabilities(patch: Parameters<typeof updateCapabilities>[0]) {
    if (!copy) return updateCapabilities(patch);
    const base = { ...copy.base, ...patch } as AgentDefinition;
    setCopies(prev => ({ ...prev, [selected]: { ...prev[selected], base } }));
  }
  const modelMissing = !!propertyForm.model && !models.some(m => m.id === propertyForm.model);
  function describeParts(form: AgentForm, base: AgentDefinition) {
    return partsFor(form, base, models.find(m => m.id === form.model)?.value.name ||
      form.model || (defaultModel ? modelOptionLabel(defaultModel) : '使用工程默认模型'));
  }
  const directory = describeParts(form, base);
  const parts = directory.filter(p => !removed.includes(p.id));
  for (const [id, draft] of Object.entries(copies)) {
    const part = describeParts(draft.form, draft.base).find(p => p.id === draft.key)!;
    parts.push({ ...part, id });
  }
  const disconnected = new Set([...detached, ...Object.keys(copies)]);
  const partIds = JSON.stringify(parts.map(part => part.id));
  useEffect(() => {
    setPositions(prev => placeParts(parts, prev));
  }, [partIds]);
  const layout = placeParts(parts, positions);
  const current = parts.find((part) => part.id === selected);
  function duplicatePart() {
    const id = 'copy:' + crypto.randomUUID();
    setCopies(prev => ({ ...prev, [id]: copy ?? copyPart(selected, form, base) }));
    select(id);
  }
  function removePart() {
    if (copy) {
      discardCopy(selected);
      select('');
      return;
    }
    connect(selected, true);
    if (['prompt', 'model', 'steps'].includes(selected)) {
      setRemoved(prev => [...prev, selected]);
      setForm(connectedDraft(form, base, new Set([selected])).form);
    } else if (selected.startsWith('skill:'))
      updateCapabilities({
        skills: base.skills?.filter((s) => skillKey(s) !== selected),
      });
    else if (selected.startsWith('mcp:'))
      updateCapabilities({
        mcp: base.mcp?.filter((b) => 'mcp:' + b.serverId !== selected),
      });
    else if (selected === 'manage') updateForm((f) => ({ ...f, agentManage: false }));
    else
      updateForm((f) => ({
        ...f,
        tools: toggleToolGroup(
          f.tools,
          AGENT_TOOL_GROUPS.find((g) => g.id === selected)!,
          false,
        ),
      }));
    select('');
  }
  function choice(
    group: string,
    id: string,
    title: string,
    add?: () => void,
    type?: string,
    keywords?: string,
  ): DirectoryItem {
    return {
      group,
      title,
      type,
      keywords,
      add: () => {
        restore(id);
        if (!parts.some((p) => p.id === id)) add?.();
        select(id);
      },
    };
  }
  const items = [
    ...directory
      .filter((p) => p.category === '角色' || p.category === '推理')
      .map((p) => choice(p.category, p.id, p.label, undefined, p.id)),
    ...AGENT_TOOL_GROUPS.map((group) =>
      choice(
        '工具',
        group.id,
        group.label,
        () => updateForm((f) => ({ ...f, tools: toggleToolGroup(f.tools, group, true) })),
        undefined,
        group.tools.join(' '),
      ),
    ),
    choice('工具', 'manage', 'Agent 管理', () => updateForm((f) => ({ ...f, agentManage: true }))),
    ...skillItems.map((item) =>
      choice(
        '扩展能力',
        skillKey(item),
        item.source + ' / ' + item.id,
        () =>
          updateCapabilities({
            skills: [
              ...(base.skills ?? []),
              {
                source: item.source,
                id: item.id,
                mode: item.modelInvocable ? 'auto' : 'manual',
                required: false,
              },
            ],
          }),
        '技能',
        item.description,
      ),
    ),
    ...mcpBindings.map((b) =>
      choice(
        '扩展能力',
        'mcp:' + b.serverId,
        b.serverId,
        () =>
          updateCapabilities({
            mcp: [
              ...(base.mcp ?? []),
              { serverId: b.serverId, tools: [], loading: 'on-demand', required: false },
            ],
          }),
        'MCP',
      ),
    ),
  ];
  return (
    <section className="studio-workspace agent-editor" hidden={hidden} aria-labelledby="agent-editor-title">
      <header className="studio-actionbar">
        <div className="studio-tabs">
          <div className="studio-tab is-active">
            <button type="button" className="studio-tab-main" onClick={() => select('role')}>
              <Icon name="person" size={14} />
              <span className="studio-tab-name" id="agent-editor-title">
                {title}
              </span>
            </button>
            <button
              type="button"
              className="studio-tab-close"
              aria-label="关闭编辑器"
              disabled={busy}
              onClick={onClose}
            >
              <Icon name="x-lg" size={12} />
            </button>
          </div>
        </div>
        <div className="studio-actions">
          {detached.size > 0 && <small>{detached.size} 项已断开，保存后移除</small>}
          <button type="button" className="proj-btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="button" onClick={submit} className="proj-btn primary" disabled={busy}>
            <Icon name="check-lg" size={14} />
            {busy ? '正在保存…' : mode === 'edit' ? '保存' : mode === 'copy' ? '保存副本' : '创建角色'}
          </button>
        </div>
      </header>
      {problem && (
        <p className="proj-alert" role="alert">
          {problem}
        </p>
      )}
      <div className="studio-canvas-area">
        <AgentCanvas
          parts={parts}
          positions={layout}
          move={changes => setPositions(prev => ({ ...prev, ...changes }))}
          viewport={memory.viewport}
          onViewport={view => { viewport.current = view; }}
          selected={selected}
          actions={{ duplicate: duplicatePart, remove: removePart }}
          detached={disconnected}
          select={select}
          connect={connect}
        />
        {!open && (
          <button type="button" className="studio-card-restore" onClick={() => setOpen(true)}>
            <Icon name="chevron-left" size={14} />
            卡片
          </button>
        )}
        <CardPanel
          id="agent-card"
          label="Agent 节点、属性与预览卡片"
          panelRef={panelRef}
          collapsed={!open}
          tabs={
            [
              { id: 'nodes', label: '节点', title: '节点目录', icon: 'boxes' },
              { id: 'properties', label: '属性', title: '节点属性', icon: 'sliders' },
              { id: 'preview', label: '预览', title: '提示词与完整定义', icon: 'eye' },
            ] as const
          }
          activeTab={tab}
          onTab={setTab}
          onCollapse={() => setOpen(false)}
        >
          {tab === 'nodes' ? (
            <NodeDirectory
              items={items}
              disabled={busy}
              folded={folded}
              onToggle={(label) =>
                setFolded((prev) =>
                  prev.includes(label) ? prev.filter((g) => g !== label) : [...prev, label],
                )
              }
            />
          ) : (
            <div className="stack studio-card-stack assembly-body" key={tab + selected}>
              {tab === 'properties' && !current && <p>请选择一个画布节点。</p>}
              {tab === 'properties' && current && (
                <>
                  <h3>
                    <Icon name={current.icon} /> {current.label}
                  </h3>
                  {selected !== 'role' && (
                    <div className="row">
                      <button
                        type="button"
                        className="proj-btn"
                        onClick={() => connect(selected, disconnected.has(selected))}
                      >
                        {disconnected.has(selected) ? '重新接入' : '断开连接'}
                      </button>
                      {(current.category === '工具' || current.category === '扩展能力') && (
                        <button type="button" className="proj-btn danger" onClick={removePart}>
                          移除节点
                        </button>
                      )}
                    </div>
                  )}
                  {selected === 'role' && (
                    <>
                      {mode !== 'edit' && (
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
                        </div>
                      )}
                      <div className="proj-field">
                        <label className="proj-label" htmlFor="agent-editor-name">
                          名称 <span className="proj-required">必填</span>
                        </label>
                        <input
                          id="agent-editor-name"
                          value={form.name}
                          disabled={busy}
                          autoComplete="off"
                          onChange={(event) =>
                            updateForm((current) => ({
                              ...current,
                              name: event.target.value,
                            }))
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
                          placeholder="角色职责（可选）"
                          onChange={(event) =>
                            updateForm((current) => ({
                              ...current,
                              description: event.target.value,
                            }))
                          }
                        />
                      </div>
                      {(extraTools.length > 0 || optionalTools.length > 0) && (
                        <small>
                          其他工具（在预览页编辑 JSON） · {[...extraTools, ...optionalTools].join('、')}
                        </small>
                      )}
                    </>
                  )}
                  {propertyKey === 'model' && (
                    <div className="proj-field">
                      <label className="proj-label" htmlFor="agent-editor-model">
                        模型
                      </label>
                      <select
                        id="agent-editor-model"
                        value={propertyForm.model}
                        disabled={busy}
                        onChange={(event) =>
                          editForm((current) => ({
                            ...current,
                            model: event.target.value,
                          }))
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
                        {modelMissing && <option value={propertyForm.model}>{propertyForm.model}（当前模型库不可用）</option>}
                      </select>
                      <small>模型能请求的工具仍受当前工程授权约束。</small>
                    </div>
                  )}
                  {propertyKey === 'steps' && (
                    <div className="proj-field">
                      <label className="proj-label" htmlFor="agent-editor-steps">
                        最大步骤
                      </label>
                      <input
                        id="agent-editor-steps"
                        type="number"
                        min={1}
                        step={1}
                        value={propertyForm.maxSteps}
                        disabled={busy}
                        placeholder="留空使用默认步数"
                        onChange={(event) =>
                          editForm((current) => ({
                            ...current,
                            maxSteps: event.target.value,
                          }))
                        }
                      />
                      <small>限制模型推理与工具调用循环的最大步数；留空使用默认值。</small>
                    </div>
                  )}
                  {propertyKey === 'prompt' && (
                    <div className="proj-field agent-form-wide">
                      <label className="proj-label" htmlFor="agent-editor-prompt">
                        系统提示词 <span className="proj-required">必填</span>
                      </label>
                      <textarea
                        id="agent-editor-prompt"
                        rows={8}
                        value={propertyForm.systemPrompt}
                        disabled={busy}
                        placeholder="描述角色职责、工作方式、输出要求与约束。"
                        onChange={(event) =>
                          editForm((current) => ({
                            ...current,
                            systemPrompt: event.target.value,
                          }))
                        }
                      />
                      <small>提示词是角色核心；模型请求、工具调用与结束判断沿用现有 Agent 核心。</small>
                    </div>
                  )}
                  {current.category === '工具' && (
                    <>
                      <p className="proj-hint">工具调用受工程授权约束。Agent 管理随群聊或执行模块生效。</p>
                      {propertyKey === 'manage' ? (
                        <p>允许作为编排器创建团队并分派任务。</p>
                      ) : (
                        AGENT_TOOL_GROUPS.find((g) => g.id === propertyKey)?.tools.map((tool) => (
                          <label key={tool} className="agent-tool-choice">
                            <input
                              type="checkbox"
                              checked={propertyForm.tools.includes(tool)}
                              disabled={propertyForm.tools.includes(tool) && current.summary === tool}
                              onChange={(event) =>
                                editForm((f) => ({
                                  ...f,
                                  tools: event.target.checked
                                    ? [...f.tools, tool]
                                    : f.tools.filter((t) => t !== tool),
                                }))
                              }
                            />
                            {tool}
                          </label>
                        ))
                      )}
                      <small>要停用整组能力，请断开连接或移除节点。</small>
                    </>
                  )}
                  {current.category === '扩展能力' && (
                    <section className="agent-form-section" aria-labelledby="agent-editor-capabilities">
                      <h3 id="agent-editor-capabilities">能力配置</h3>
                      <p className="proj-hint">
                        角色只保存显式选择的技能与 MCP
                        工具；工程授权与本机连接分别管理。未授权的绑定可保存为草稿，运行前预览会给出提示。
                      </p>
                      {((propertyBase as any).skills ?? []).map(
                        (skill: any, index: number) =>
                          skillKey(skill) === propertyKey && (
                            <div className="agent-row" key={'skill-' + index}>
                              <div className="agent-row-head">
                                <strong>技能 {index + 1}</strong>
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
                                    const next = [...(((propertyBase as any).skills ?? []) as any[])];
                                    let mode = next[index].mode;
                                    // 元数据禁止的模式不能继续保留：切换技能后自动落到仍允许的调用方式。
                                    if (item && mode !== 'manual' && !item.modelInvocable) mode = 'manual';
                                    if (
                                      item &&
                                      mode === 'manual' &&
                                      !item.userInvocable &&
                                      item.modelInvocable
                                    )
                                      mode = 'auto';
                                    renamePart(skillKey({ source, id }));
                                    next[index] = {
                                      ...next[index],
                                      source,
                                      id,
                                      mode,
                                    };
                                    editCapabilities({ skills: next });
                                  }}
                                >
                                  {!skillItems.some(
                                    (item) => item.source === skill.source && item.id === skill.id,
                                  ) && (
                                    <option value={skill.source + '|' + skill.id}>
                                      {skill.source}/{skill.id}（缺失）
                                    </option>
                                  )}
                                  {skillItems.map((item) => (
                                    <option
                                      disabled={propertyBase.skills?.some(
                                        (s, i) => i !== index && skillKey(s) === skillKey(item),
                                      )}
                                      key={item.source + '/' + item.id}
                                      value={item.source + '|' + item.id}
                                    >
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
                                    const next = [...(((propertyBase as any).skills ?? []) as any[])];
                                    next[index] = {
                                      ...next[index],
                                      mode: event.target.value,
                                    };
                                    editCapabilities({ skills: next });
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
                                    const next = [...(((propertyBase as any).skills ?? []) as any[])];
                                    next[index] = {
                                      ...next[index],
                                      required: event.target.checked,
                                    };
                                    editCapabilities({ skills: next });
                                  }}
                                />
                                <span>必需（不可用时阻止启动）</span>
                              </label>
                            </div>
                          ),
                      )}
                      {((propertyBase as any).mcp ?? []).map((binding: any, index: number) => {
                        if ('mcp:' + binding.serverId !== propertyKey) return null;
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
                            if (info.configured && !info.targetOk)
                              reasons.push('工程绑定目标与本机配置不一致');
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
                            </div>
                            <label className="proj-field">
                              <span>工程服务别名</span>
                              <select
                                value={binding.serverId}
                                onChange={(event) => {
                                  const next = [...(((propertyBase as any).mcp ?? []) as any[])];
                                  renamePart('mcp:' + event.target.value);
                                  next[index] = {
                                    ...next[index],
                                    serverId: event.target.value,
                                  };
                                  editCapabilities({ mcp: next });
                                }}
                              >
                                {!mcpBindings.some((item) => item.serverId === binding.serverId) && (
                                  <option value={binding.serverId}>{binding.serverId}（未绑定）</option>
                                )}
                                {mcpBindings.map((item) => (
                                  <option
                                    disabled={propertyBase.mcp?.some(
                                      (b, i) => i !== index && b.serverId === item.serverId,
                                    )}
                                    key={item.serverId}
                                    value={item.serverId}
                                  >
                                    {item.serverId}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <p className="lib-hint">
                              已选 {selectedTools.length} 项 / 目录 {catalogTools.length} 项 · 加载方式{' '}
                              {loadingLabel} · {binding.required === true ? '必需' : '可选'} ·{' '}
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
                                禁止项：{forbidden.join('；')}
                                。仍可保存为草稿；运行前预览会提示缺失或未授权。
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
                                        const next = [...(((propertyBase as any).mcp ?? []) as any[])];
                                        const tools = new Set<string>(next[index].tools ?? []);
                                        if (event.target.checked) tools.add(tool);
                                        else tools.delete(tool);
                                        next[index] = {
                                          ...next[index],
                                          tools: [...tools],
                                        };
                                        editCapabilities({ mcp: next });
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
                                  该服务没有缓存的工具目录；请先在“MCP
                                  服务”中启用并刷新目录，或保存为草稿后修复。
                                </p>
                              )}
                            </div>
                            {missingTools.length > 0 && (
                              <p className="proj-hint">
                                已选但不在最新目录：
                                {missingTools.join('、')}
                              </p>
                            )}
                            <label className="proj-field">
                              <span>加载方式</span>
                              <select
                                value={binding.loading ?? ''}
                                onChange={(event) => {
                                  const next = [...(((propertyBase as any).mcp ?? []) as any[])];
                                  next[index] = {
                                    ...next[index],
                                    ...(event.target.value
                                      ? { loading: event.target.value }
                                      : { loading: undefined }),
                                  };
                                  editCapabilities({ mcp: next });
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
                                  const next = [...(((propertyBase as any).mcp ?? []) as any[])];
                                  next[index] = {
                                    ...next[index],
                                    required: event.target.checked,
                                  };
                                  editCapabilities({ mcp: next });
                                }}
                              />
                              <span>必需（工具不可用或未授权时阻止启动）</span>
                            </label>
                          </div>
                        );
                      })}
                    </section>
                  )}
                </>
              )}
              {tab === 'preview' && (
                <>
                  {agentFormErrors(active.form).length ? (
                    <p className="proj-hint">{agentFormErrors(active.form).join(' ')}</p>
                  ) : (
                    <PromptPreview projectId={projectId} value={{ definition: previewDefinition() }} />
                  )}
                  <details className="advanced agent-advanced" ref={advancedDetails}>
                    <summary
                      onClick={() => {
                        // Refresh when opening, before the browser toggles the element. Doing this
                        // in the click keeps user edits from racing an async `toggle` event.
                        if (advancedDetails.current?.open) return;
                        setAdvancedText(JSON.stringify(previewDefinition(), null, 2));
                        setAdvancedError('');
                      }}
                    >
                      高级 JSON（查看/应用完整定义）
                    </summary>
                    <p className="proj-hint">
                      用于保留或编辑画布未暴露的字段，例如
                      optionalTools、enableFinishTask、maxOutput、temperature、parallel、resultBudget、tags。
                      画布编辑会保留原定义中的未知字段；应用 JSON 后画布按新定义刷新。
                    </p>
                    {advancedError && (
                      <p className="proj-alert" role="alert">
                        {advancedError}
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
                        }}
                      >
                        读取当前画布
                      </button>
                    </div>
                  </details>
                </>
              )}
            </div>
          )}
        </CardPanel>
      </div>
    </section>
  );
}
