import { useState } from 'react';
import { cn } from 'cn';
import { ChevronDownIcon, TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { FieldDescription, FieldGroup, FieldLegend, FieldSet } from '@/components/ui/field';
import { InterfaceDialog, affectedLinks } from './InterfaceDialog';
import type { Catalog, Edge, Node, Values } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { QuestionOptions } from './QuestionOptions';
import { JsonField } from '@/components/patterns/json-field';
import {
  InputBody,
  SupervisorFields,
  DiscussionFields,
  DecisionFields,
  PortFields,
  ToolFields,
} from './TextFields';
import {
  CheckboxField,
  FieldDisabledProvider,
  SelectField,
  TextAreaField,
  TextField,
  type FieldOption,
} from './PropertiesFields';
import { supervisorName, supervisorTitle } from './teamNodes';
import { from, ports, to } from './graph';
import { resolveCallTarget, workflowChoices } from './moduleLogic';

const SECTION = 'border-x-0 border-t border-b-0 border-border px-0 pt-3 pb-0';
const SECTION_TRIGGER =
  'h-auto w-full justify-between px-0 py-1 font-medium hover:bg-transparent';

export function PropertyHeading({ id, running = false }: { id: string; running?: boolean }) {
  return (
    <div className="property-heading flex items-center justify-between gap-3">
      <h3 className="m-0 flex-none text-sm font-medium">
        {running ? '节点属性 · 运行配置' : '节点属性'}
      </h3>
      <code
        title="节点 ID"
        className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
      >
        {id}
      </code>
    </div>
  );
}

export function Properties({
  node: n,
  nodes = [],
  deletePort,
  catalog,
  types,
  change,
  enter,
  connected = {},
  edges = [],
  readOnly = false,
}: {
  node: Node;
  nodes?: Node[];
  deletePort?: (id: string, target?: string) => void;
  catalog: Catalog;
  types: NodeCatalog;
  change: (node: Node, edges?: Edge[]) => void;
  enter: () => void;
  connected?: Record<string, boolean>;
  edges?: Edge[];
  /** Execution/snapshot views show the run-time public configuration without write controls. */
  readOnly?: boolean;
}) {
  const [candidate, setCandidate] = useState<Node>();
  const c = n.config;
  const patch = (v: Values) => {
    const config = { ...c, ...v };
    for (const key of Object.keys(v)) if (v[key] === undefined) delete config[key];
    const next = { ...n, config };
    if (['template', 'call', 'tool'].includes(n.type) && affectedLinks(next, edges, types).length)
      setCandidate(next);
    else change(next);
  };
  const normal = n.type === 'agent' && c.mode === 'normal';
  const bound =
    (c.tools as string[] | undefined) ??
    catalog['agent-templates'].find((t) => t.id === c.template)?.value.tools ??
    [];
  const inputs = Array.isArray(c.inputs) ? c.inputs : undefined;
  const inputPorts = (placement: 'section' | 'nested') =>
    inputs && (
      <PortFields
        merge={n.type === 'merge'}
        list={inputs}
        remove={deletePort}
        change={(inputs) => patch({ inputs })}
        className={placement === 'nested' ? 'border-0 p-0' : SECTION}
      />
    );
  const promptOverride = !!c.template && (
    <TextAreaField
      label="覆盖角色提示词"
      placeholder="留空跟随模板"
      value={String(c.prompt ?? '')}
      onChange={(value) => patch({ prompt: value || undefined })}
    />
  );
  const meta = types.nodes.find((t) => t.name === c.name && t.type === n.type);
  const typeInfo = types.nodes.find((t) => t.type === n.type)?.portInfo;
  const shape = ports(n, types);
  const callTarget =
    String(n.type) === 'call' ? resolveCallTarget(c, types.projectWorkflows ?? catalog.workflows) : undefined;
  const callChoices =
    String(n.type) === 'call' ? workflowChoices(types.projectWorkflows ?? catalog.workflows) : [];
  const portDescription = (direction: 'inputs' | 'outputs', key: string) =>
    typeInfo?.[direction]?.[key]?.description;
  const templateOptions: FieldOption[] = [
    ...(c.mode !== 'supervisor' ? [{ value: '', label: '临时角色' }] : []),
    ...(c.template && !catalog['agent-templates'].some((r) => r.id === c.template)
      ? [{ value: String(c.template), label: String(c.template) + '（不可用）' }]
      : []),
    ...catalog['agent-templates']
      .filter((r) => c.mode !== 'supervisor' || r.value.agentManage)
      .map((r) => ({ value: r.id, label: r.value.name })),
  ];
  const modelOptions: FieldOption[] = [
    { value: '', label: '工程默认' },
    ...(c.model && !catalog.models.some((m) => m.id === c.model)
      ? [{ value: String(c.model), label: String(c.model) + '（不可用）' }]
      : []),
    ...(c.mode && c.template ? [{ value: '$role', label: '跟随角色' }] : []),
    ...catalog.models.map((m) => ({ value: m.id, label: m.value.name })),
  ];
  const workflowOptions: FieldOption[] = [
    ...callChoices.map((choice) => ({ value: choice.id, label: choice.name })),
    ...(c.workflowId && !callChoices.some((choice) => choice.id === c.workflowId)
      ? [{ value: String(c.workflowId), label: String(c.workflowId) + '（不可用）' }]
      : []),
  ];
  return (
    <>
      <FieldDisabledProvider disabled={readOnly}>
        <FieldSet
          className="properties flex min-w-0 flex-col gap-3.5 border-x-0 border-t-0 border-b-0 border-border p-0"
          disabled={readOnly}
        >
          {candidate && candidate.id === n.id && !readOnly && (
            <InterfaceDialog
              initial={candidate}
              edges={edges}
              nodes={nodes}
              types={types}
              save={change}
              onClose={() => setCandidate(undefined)}
            />
          )}
          <TextField
            label="显示名称"
            value={c.mode === 'supervisor' && n.label ? supervisorTitle(n.label) : (n.label ?? '')}
            placeholder={c.mode === 'supervisor' ? supervisorName : undefined}
            onChange={(label) => change({ ...n, label })}
          />
          {n.type === 'module' && c.kind === 'composite' && (
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={enter}>
              进入编辑
            </Button>
          )}
          {n.type === 'start' && Array.isArray(c.outputs) && (
            <PortFields
              list={c.outputs}
              remove={deletePort}
              change={(outputs) => patch({ outputs })}
              className={SECTION}
            />
          )}
          {!normal && inputPorts('section')}
          {String(n.type) === 'call' && (
            <FieldSet className={cn('grid min-w-0 gap-3', SECTION)}>
              <FieldLegend variant="label">工作流调用</FieldLegend>
              <SelectField
                label="目标工作流"
                value={String(c.workflowId ?? '')}
                placeholder="请选择目标工作流"
                options={workflowOptions}
                onChange={(workflowId) => patch({ workflowId })}
              />
              {!c.workflowId && (
                <FieldDescription>选择目标工作流后，节点端口来自目标工作流的入口与出口。</FieldDescription>
              )}
              {callTarget?.missing && (
                <Alert variant="destructive">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription>找不到目标工作流，请重新选择。</AlertDescription>
                </Alert>
              )}
              {callTarget?.resource && (
                <>
                  <FieldDescription>
                    公开输入：
                    {Object.entries(shape.inputs)
                      .map(([key, type]) => key + ' · ' + type)
                      .join('，') || '无'}
                  </FieldDescription>
                  <FieldDescription>
                    公开输出：
                    {Object.entries(shape.outputs)
                      .map(([key, type]) => key + ' · ' + type)
                      .join('，') || '无'}
                  </FieldDescription>
                </>
              )}
            </FieldSet>
          )}
          {(n.type === 'condition' || c.mode === 'judge') && Array.isArray(c.inputs) && (
            <DecisionFields config={c} models={catalog.models} patch={patch} className={SECTION} />
          )}
          {c.mode === 'supervisor' && <SupervisorFields config={c} catalog={catalog} patch={patch} />}
          {n.type === 'agent' && c.mode !== 'judge' && (
            <>
              <FieldGroup
                className={cn(
                  'gap-3',
                  normal
                    ? 'grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] items-start'
                    : 'flex flex-col',
                )}
              >
                <SelectField
                  label="角色模板"
                  value={String(c.template ?? '')}
                  options={templateOptions}
                  onChange={(id) => {
                    const row = catalog['agent-templates'].find((r) => r.id === id);
                    if (c.mode === 'supervisor') {
                      patch({ template: row?.id, prompt: undefined });
                      return;
                    }
                    patch({
                      template: row?.id,
                      definition: row
                        ? undefined
                        : { name: '临时角色', systemPrompt: '请完成所给任务。' },
                      tools: undefined,
                      prompt: undefined,
                      followRole: row ? c.followRole : undefined,
                    });
                  }}
                />
                <SelectField
                  label="模型"
                  value={c.followRole ? '$role' : String(c.model ?? '')}
                  options={modelOptions}
                  onChange={(id) =>
                    patch({
                      model: id === '$role' ? undefined : id || undefined,
                      followRole: id === '$role' ? true : undefined,
                    })
                  }
                />
              </FieldGroup>
              <TextAreaField
                label="本次任务"
                rows={normal ? 5 : 2}
                value={String(c.task ?? '')}
                onChange={(task) => patch({ task: task || undefined })}
              />
              {!normal && promptOverride}
              <FieldDescription>输出为最后一条回复的完整正文。空白时自动补写一次。</FieldDescription>
              {!c.template && (
                <TextAreaField
                  label="系统提示词"
                  value={String((c.definition as Values)?.systemPrompt ?? '')}
                  onChange={(systemPrompt) =>
                    patch({
                      definition: {
                        ...(c.definition as Values),
                        systemPrompt,
                      },
                    })
                  }
                />
              )}
              {normal && (
                <FieldGroup className="grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] items-end gap-3">
                  <SelectField
                    label="执行职责"
                    value={String(c.stage ?? '')}
                    options={[
                      { value: '', label: '普通任务' },
                      { value: 'review', label: '独立审查' },
                    ]}
                    onChange={(stage) =>
                      patch({
                        stage: stage || undefined,
                        keepContext: undefined,
                        tools: undefined,
                      })
                    }
                  />
                  {!c.stage && (
                    <CheckboxField
                      label="退回重跑时保留对话"
                      checked={c.keepContext === true}
                      onChange={(checked) => patch({ keepContext: checked || undefined })}
                    />
                  )}
                </FieldGroup>
              )}
              {normal && inputs && (
                <Collapsible className={cn('agent-section', SECTION)} key={n.id + '-ports'}>
                  <CollapsibleTrigger
                    render={
                      <Button type="button" variant="ghost" size="sm" className={SECTION_TRIGGER} />
                    }
                  >
                    文本端口{' '}
                    <span className="max-w-[58%] truncate text-xs font-normal text-primary">
                      {inputs.map((port) => port.label || '未命名').join('、') || '无'}
                    </span>
                    <ChevronDownIcon
                      data-icon="inline-end"
                      className="transition-transform group-data-[panel-open]/button:rotate-180"
                    />
                  </CollapsibleTrigger>
                  <CollapsibleContent keepMounted className="mt-2">
                    {inputPorts('nested')}
                  </CollapsibleContent>
                </Collapsible>
              )}
              {normal && promptOverride && (
                <Collapsible className={cn('agent-section', SECTION)} key={n.id + '-prompt'}>
                  <CollapsibleTrigger
                    render={
                      <Button type="button" variant="ghost" size="sm" className={SECTION_TRIGGER} />
                    }
                  >
                    角色提示词{' '}
                    <span className="text-xs font-normal text-primary">
                      {c.prompt ? '已覆盖' : '跟随模板'}
                    </span>
                    <ChevronDownIcon
                      data-icon="inline-end"
                      className="transition-transform group-data-[panel-open]/button:rotate-180"
                    />
                  </CollapsibleTrigger>
                  <CollapsibleContent keepMounted className="mt-2">
                    {promptOverride}
                  </CollapsibleContent>
                </Collapsible>
              )}
              {normal && !c.stage && (
                <Collapsible className={cn('agent-section', SECTION)} key={n.id + '-tools'}>
                  <CollapsibleTrigger
                    render={
                      <Button type="button" variant="ghost" size="sm" className={SECTION_TRIGGER} />
                    }
                  >
                    可用工具{' '}
                    <span className="text-xs font-normal text-primary">
                      {c.template && c.tools === undefined ? '跟随角色' : '已选'} · {bound.length}
                    </span>
                    <ChevronDownIcon
                      data-icon="inline-end"
                      className="transition-transform group-data-[panel-open]/button:rotate-180"
                    />
                  </CollapsibleTrigger>
                  <CollapsibleContent keepMounted className="mt-2">
                    <FieldGroup className="gap-2">
                      {!!c.template && c.tools !== undefined && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="self-start"
                          onClick={() => patch({ tools: undefined })}
                        >
                          跟随角色工具
                        </Button>
                      )}
                      {types.tools.map((tool) => (
                        <CheckboxField
                          key={tool}
                          label={tool}
                          checked={bound.includes(tool)}
                          onChange={(checked) =>
                            patch({
                              tools: checked ? [...bound, tool] : bound.filter((v) => v !== tool),
                            })
                          }
                        />
                      ))}
                    </FieldGroup>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </>
          )}
          {n.type === 'module' && c.kind === 'atomic' && (
            <DiscussionFields config={c} catalog={catalog} patch={patch} />
          )}
          {n.type === 'tool' && c.params !== undefined && (
            <ToolFields
              form={meta?.form ?? {}}
              params={c.params as Values}
              connected={connected}
              nodeId={readOnly ? undefined : n.id}
              workspace={readOnly ? undefined : types.workspace}
              sources={Object.fromEntries(
                edges.flatMap((e) => {
                  if (e.kind !== 'data' || e.to[0] !== n.id) return [];
                  const src = nodes.find((v) => v.id === e.from[0]);
                  return [[e.to[1], (src?.label || e.from[0]) + ' / ' + e.from[1]]];
                }),
              )}
              change={(params) => patch({ params })}
            />
          )}
          {(n.type === 'input' || n.type === 'constant') && typeof c.value === 'string' && (
            <InputBody
              label={n.type === 'constant' ? '常量值' : '输入正文'}
              value={c.value}
              description={String(c.description ?? '')}
              patch={patch}
            />
          )}
          {n.type === 'template' && (
            <>
              <TextAreaField
                label="模板文本"
                value={String(c.template ?? '')}
                onChange={(template) => patch({ template })}
              />
              <FieldDescription>
                占位符 {'{{name}}'} 自动成为输入端口；{'{{name?}}'} 表示可选。当前输入：
                {Object.keys(shape.inputs).length
                  ? Object.entries(shape.inputs)
                      .map(([k, t]) => k + ' · ' + t)
                      .join('，')
                  : '无'}
              </FieldDescription>
            </>
          )}
          {n.type === 'concat' && (
            <TextAreaField
              label="分隔符"
              rows={2}
              value={String(c.separator ?? '')}
              onChange={(separator) => patch({ separator })}
            />
          )}
          {n.type === 'merge' && (
            <FieldDescription>只传递唯一命中分支的正文，多路同时命中时报告冲突。</FieldDescription>
          )}
          {n.type === 'wait' && <FieldDescription>等待已连接的上游全部完成或跳过后继续。</FieldDescription>}
          {n.type === 'question' && (
            <>
              <TextAreaField
                label="问题"
                value={String(c.question ?? '')}
                onChange={(question) => patch({ question })}
              />
              <SelectField
                label="回答类型"
                value={String(c.type ?? 'text')}
                options={[
                  { value: 'text', label: '文本' },
                  { value: 'single_select', label: '单选' },
                  { value: 'multi_select', label: '多选' },
                ]}
                onChange={(type) => {
                  if (type === 'text') patch({ type, allowCustom: undefined });
                  else if (type === 'single_select' && Array.isArray(c.options)) {
                    const first = c.options.findIndex((item) => item.recommended);
                    patch({
                      type,
                      options: c.options.map((item, i) =>
                        item.recommended && i !== first ? { ...item, recommended: false } : item,
                      ),
                    });
                  } else patch({ type });
                }}
              />
              {String(c.type ?? 'text') !== 'text' && (
                <QuestionOptions
                  key={n.id}
                  single={c.type === 'single_select'}
                  options={Array.isArray(c.options) ? c.options : []}
                  change={(options) => patch({ options })}
                />
              )}
              <TextField
                label="标题"
                value={String(c.title ?? '')}
                onChange={(title) => patch({ title })}
              />
              <CheckboxField
                label="必答"
                checked={c.required !== false}
                onChange={(checked) => patch({ required: checked })}
              />
              {String(c.type ?? 'text') !== 'text' && (
                <CheckboxField
                  label="允许自定义回答"
                  checked={c.allowCustom === true}
                  onChange={(checked) => patch({ allowCustom: checked })}
                />
              )}
            </>
          )}
          {n.type === 'note' && (
            <TextAreaField
              label="注释内容"
              value={String(c.text ?? '')}
              placeholder="仅用于画布说明，不参与执行。"
              onChange={(text) => patch({ text })}
            />
          )}
          {n.type === 'confirm' && (
            <>
              <TextAreaField
                label="确认问题"
                value={String(c.question ?? '')}
                onChange={(question) => patch({ question })}
              />
              <TextField
                label="确认按钮"
                value={String(c.confirmLabel ?? '确认')}
                onChange={(confirmLabel) => patch({ confirmLabel })}
              />
              <TextField
                label="取消按钮"
                value={String(c.cancelLabel ?? '取消')}
                onChange={(cancelLabel) => patch({ cancelLabel })}
              />
              <TextField
                label="标题"
                value={String(c.title ?? '')}
                onChange={(title) => patch({ title })}
              />
            </>
          )}
          {n.type !== 'subgraph' && (
            <>
              {!['start', 'end', 'agent', 'module', 'subgraph', 'call'].includes(n.type) && (
                <FieldDescription className="port-summary">
                  输入：
                  {Object.entries(shape.inputs)
                    .map(([k, t]) => {
                      const description = portDescription('inputs', k);
                      return k + ' · ' + t + (description ? '（' + description + '）' : '');
                    })
                    .join('，') || '无'}
                  ；输出：
                  {Object.entries(shape.outputs)
                    .map(([k, t]) => {
                      const description = portDescription('outputs', k);
                      return k + ' · ' + t + (description ? '（' + description + '）' : '');
                    })
                    .join('，') || '无'}
                </FieldDescription>
              )}
              <Collapsible className={cn('advanced', SECTION)} key={n.id + '-advanced'}>
                <CollapsibleTrigger
                  render={<Button type="button" variant="ghost" size="sm" className={SECTION_TRIGGER} />}
                >
                  高级设置
                  <ChevronDownIcon
                    data-icon="inline-end"
                    className="transition-transform group-data-[panel-open]/button:rotate-180"
                  />
                </CollapsibleTrigger>
                <CollapsibleContent keepMounted className="mt-2">
                  <JsonField
                    label="节点配置 JSON"
                    value={c}
                    change={(v) => {
                      if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error();
                      if (
                        ['inputs', 'outputs', 'graph', 'layout'].some(
                          (key) => JSON.stringify(v[key]) !== JSON.stringify(c[key]),
                        )
                      )
                        throw Error('端口与组合内容请在画布中修改，以便同步检查连线。');
                      if (v.tools !== undefined && !Array.isArray(v.tools)) throw Error();
                      const nextShape = ports({ ...n, config: v }, types);
                      const affected = edges.filter((edge) => {
                        if (from(edge) === n.id) {
                          const port = edge.kind === 'data' ? edge.from[1] : undefined;
                          return port !== undefined && !Object.hasOwn(nextShape.outputs, port);
                        }
                        if (to(edge) === n.id) {
                          const port = edge.kind === 'data' ? edge.to[1] : undefined;
                          return port !== undefined && !Object.hasOwn(nextShape.inputs, port);
                        }
                        return false;
                      });
                      if (affected.length)
                        throw Error(
                          '修改端口会影响以下连线，请先移除后再改：' +
                            affected.map((edge) => from(edge) + ' → ' + to(edge)).join('、'),
                        );
                      change({ ...n, config: v });
                    }}
                  />
                </CollapsibleContent>
              </Collapsible>
            </>
          )}
        </FieldSet>
      </FieldDisabledProvider>
      {n.type === 'subgraph' && (
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={enter}>
          进入子图
        </Button>
      )}
    </>
  );
}
