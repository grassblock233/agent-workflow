import { useEffect, useRef, useState } from 'react';
import {
  BoxesIcon,
  CheckIcon,
  ChevronLeftIcon,
  EyeIcon,
  SlidersHorizontalIcon,
  UserRoundIcon,
  XIcon,
} from 'lucide-react';
import AgentCanvas from './AgentCanvas';
import { saveCanvasMemory, useCanvasMemory } from '../workflow/viewport';
import { copyPart, installPart, type PartDraft, connectedDraft, partsFor, placeParts, skillKey } from './agentAssembly';
import { notifySuccess } from '../lib/notify';
import type { Catalog, ModelResource, Resource } from '@weave/contracts';
import type { AgentDefinition, LibraryAgent } from '../api/library';
import { api, request } from '../api/index';
import { projects } from '../api/projects';
import { describeProjectError, errorCode, modelOptionLabel } from '../projects/logic';
import { CardPanel, NodeDirectory, type DirectoryItem } from '../projects/CardPanel';
import { InlineAlert } from '@/components/patterns/inline-alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import {
  AgentCapabilities,
  type CapabilityPatch,
  type McpBindingInfo,
  type SkillCatalogItem,
} from './AgentCapabilities';
import {
  AgentModelField,
  AgentPromptField,
  AgentRoleFields,
  AgentToolFields,
} from './AgentEditorFields';
import { AgentPreviewPane } from './AgentPreviewPane';
import {
  AGENT_TOOL_GROUPS,
  agentFormErrors,
  agentToForm,
  blankAgentForm,
  formToAgent,
  toggleToolGroup,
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
  const [initial] = useState(() => {
    const source: AgentDefinition =
      mode === 'new'
        ? { name: '新 Agent', systemPrompt: '' }
        : structuredClone(agent!.value ?? { name: agent!.name, systemPrompt: '' });
    if (mode === 'copy') source.name = (source.name || agent!.name) + ' 副本';
    Reflect.deleteProperty(source, 'maxSteps');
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
  const notify = notifySuccess;
  const [skillItems, setSkillItems] = useState<SkillCatalogItem[]>([]);
  const [mcpBindings, setMcpBindings] = useState<McpBindingInfo[]>([]);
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
      request<{ items: SkillCatalogItem[] }>(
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
        const bindings: McpBindingInfo[] = [];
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
  function updateCapabilities(patch: CapabilityPatch) {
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

  function refreshAdvanced() {
    setAdvancedText(JSON.stringify(previewDefinition(), null, 2));
    setAdvancedError('');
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
    Reflect.deleteProperty(next, 'maxSteps');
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
      select(!active.form.name.trim() ? 'role' : 'prompt');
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
  function editCapabilities(patch: CapabilityPatch) {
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
  const CurrentIcon = current?.icon;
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
    if (selected === 'prompt' || selected === 'model') {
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
        item.id,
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
        '技能 · ' + item.source,
        item.source + ' ' + item.description,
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
  const errors = agentFormErrors(active.form);
  return (
    <section
      className="studio-workspace agent-editor relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background [&[hidden]]:hidden"
      hidden={hidden}
      aria-labelledby="agent-editor-title"
    >
      <header className="studio-actionbar flex flex-none flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-border bg-background px-[clamp(14px,2.2vw,22px)] py-1.5">
        <div className="studio-tabs flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden p-0.5">
          <div className="studio-tab is-active flex min-w-0 max-w-[250px] flex-none items-center rounded-2xl border border-border bg-card text-primary shadow-sm max-[720px]:max-w-[190px]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="studio-tab-main h-8 max-w-[210px] min-w-0 justify-start gap-1.5 rounded-2xl px-2 text-xs font-semibold text-primary max-[720px]:max-w-[150px]"
              onClick={() => select('role')}
            >
              <UserRoundIcon data-icon="inline-start" aria-hidden="true" />
              <span className="studio-tab-name min-w-0 truncate" id="agent-editor-title">
                {title}
              </span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="studio-tab-close size-6 flex-none text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label="关闭编辑器"
              disabled={busy}
              onClick={onClose}
            >
              <XIcon aria-hidden="true" />
            </Button>
          </div>
        </div>
        <div className="studio-actions ms-auto flex flex-wrap items-center gap-2 max-[720px]:w-full max-[720px]:justify-start">
          {detached.size > 0 && (
            <Badge variant="warning">{detached.size} 项已断开，保存后移除</Badge>
          )}
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="button" size="sm" onClick={submit} disabled={busy}>
            {busy ? (
              <Spinner data-icon="inline-start" aria-hidden="true" />
            ) : (
              <CheckIcon data-icon="inline-start" aria-hidden="true" />
            )}
            {busy ? '正在保存…' : mode === 'edit' ? '保存' : mode === 'copy' ? '保存副本' : '创建角色'}
          </Button>
        </div>
      </header>
      {problem && <InlineAlert tone="destructive">{problem}</InlineAlert>}
      <div className="studio-canvas-area relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background isolation-isolate [--studio-card-inset:12px] [--studio-bottom-restore-offset:14px] [--studio-bottom-restore-height:28px] [--studio-bottom-restore-clearance:calc(var(--studio-bottom-restore-offset)+var(--studio-bottom-restore-height)+8px)]">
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
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="studio-card-restore absolute top-[var(--studio-card-inset)] right-[var(--studio-card-inset)] z-[15] inline-flex h-auto min-h-[30px] items-center gap-1.5 rounded-xl bg-card px-2.5 py-1 text-xs shadow-sm hover:border-primary/40 hover:bg-primary/10 hover:text-primary"
            onClick={() => setOpen(true)}
          >
            <ChevronLeftIcon data-icon="inline-start" aria-hidden="true" />
            卡片
          </Button>
        )}
        <CardPanel
          id="agent-card"
          label="Agent 节点、属性与预览卡片"
          panelRef={panelRef}
          collapsed={!open}
          tabs={
            [
              { id: 'nodes', label: '节点', title: '节点目录', icon: BoxesIcon },
              { id: 'properties', label: '属性', title: '节点属性', icon: SlidersHorizontalIcon },
              { id: 'preview', label: '预览', title: '提示词与完整定义', icon: EyeIcon },
            ] as const
          }
          activeTab={tab}
          onTab={setTab}
          onCollapse={() => setOpen(false)}
          panels={{
            nodes: (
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
            ),
            properties: (
              <div className="stack studio-card-stack assembly-body flex flex-col gap-2.5">
            {!current && (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <BoxesIcon aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>请选择一个画布节点。</EmptyTitle>
                </EmptyHeader>
              </Empty>
            )}
            {current && (
              <>
                <h3 className="m-0 mb-1 flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  {CurrentIcon && <CurrentIcon aria-hidden="true" className="size-3.5 shrink-0" />}
                  {current.label}
                </h3>
                {selected !== 'role' && (
                  <div className="row flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => connect(selected, disconnected.has(selected))}
                    >
                      {disconnected.has(selected) ? '重新接入' : '断开连接'}
                    </Button>
                    {(current.category === '工具' || current.category === '扩展能力') && (
                      <Button type="button" variant="destructive" size="sm" onClick={removePart}>
                        移除节点
                      </Button>
                    )}
                  </div>
                )}
                {selected === 'role' && (
                  <AgentRoleFields
                    mode={mode}
                    agentId={agentId}
                    name={form.name}
                    description={form.description}
                    busy={busy}
                    problem={problem}
                    extraTools={extraTools}
                    optionalTools={optionalTools}
                    onAgentIdChange={(value) => {
                      setAgentId(value);
                      if (problem) setProblem('');
                    }}
                    onNameChange={(value) =>
                      updateForm((currentForm) => ({ ...currentForm, name: value }))
                    }
                    onDescriptionChange={(value) =>
                      updateForm((currentForm) => ({ ...currentForm, description: value }))
                    }
                  />
                )}
                {propertyKey === 'model' && (
                  <AgentModelField
                    value={propertyForm.model}
                    models={models}
                    defaultModel={defaultModel}
                    modelMissing={modelMissing}
                    busy={busy}
                    onChange={(value) =>
                      editForm((currentForm) => ({ ...currentForm, model: value }))
                    }
                  />
                )}
                {propertyKey === 'prompt' && (
                  <AgentPromptField
                    value={propertyForm.systemPrompt}
                    busy={busy}
                    invalid={problem.includes('提示词')}
                    onChange={(value) =>
                      editForm((currentForm) => ({ ...currentForm, systemPrompt: value }))
                    }
                  />
                )}
                {current.category === '工具' && (
                  <AgentToolFields
                    groupId={propertyKey}
                    summary={current.summary}
                    tools={propertyForm.tools}
                    busy={busy}
                    onToggle={(tool, checked) =>
                      editForm((currentForm) => ({
                        ...currentForm,
                        tools: checked
                          ? [...currentForm.tools, tool]
                          : currentForm.tools.filter((t) => t !== tool),
                      }))
                    }
                  />
                )}
                {current.category === '扩展能力' && (
                  <AgentCapabilities
                    propertyKey={propertyKey}
                    propertyBase={propertyBase}
                    skillItems={skillItems}
                    mcpBindings={mcpBindings}
                    onRenamePart={renamePart}
                    onEditCapabilities={editCapabilities}
                  />
                )}
              </>
            )}
              </div>
            ),
            preview: (
              <div className="stack studio-card-stack assembly-body flex flex-col gap-2.5">
                <AgentPreviewPane
                  projectId={projectId}
                  value={{ definition: previewDefinition() }}
                  errors={errors}
                  advancedText={advancedText}
                  advancedError={advancedError}
                  busy={busy}
                  onAdvancedTextChange={(value) => {
                    setAdvancedText(value);
                    if (advancedError) setAdvancedError('');
                  }}
                  onRefreshAdvanced={refreshAdvanced}
                  onApplyAdvanced={applyAdvanced}
                />
              </div>
            ),
          }}
        />
      </div>
    </section>
  );
}
