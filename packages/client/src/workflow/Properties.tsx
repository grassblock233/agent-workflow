import { useState } from 'react';
import { InterfaceDialog, affectedLinks } from './InterfaceDialog';
import type { Catalog, Edge, Node, Values } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { QuestionOptions } from './QuestionOptions';
import { JsonField } from '../primitives/JsonField';
import {
  InputBody,
  SupervisorFields,
  DiscussionFields,
  DecisionFields,
  PortFields,
  ToolFields,
} from './TextFields';
import { supervisorName, supervisorTitle } from './teamNodes';
import { from, ports, to } from './graph';
import { resolveCallTarget, workflowChoices } from './moduleLogic';

export function PropertyHeading({ id, running = false }: { id: string; running?: boolean }) {
  return (
    <div className="property-heading">
      <h3>{running ? '节点属性 · 运行配置' : '节点属性'}</h3>
      <code title="节点 ID">{id}</code>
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
  const inputPorts = inputs && (
    <PortFields
      merge={n.type === 'merge'}
      list={inputs}
      remove={deletePort}
      change={(inputs) => patch({ inputs })}
    />
  );
  const promptOverride = !!c.template && (
    <label>
      覆盖角色提示词
      <textarea
        placeholder="留空跟随模板"
        value={String(c.prompt ?? '')}
        onChange={(e) => patch({ prompt: e.target.value || undefined })}
      />
    </label>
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
  return (
    <fieldset className="properties" disabled={readOnly}>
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
      <label>
        显示名称
        <input
          value={c.mode === 'supervisor' && n.label ? supervisorTitle(n.label) : n.label ?? ''}
          placeholder={c.mode === 'supervisor' ? supervisorName : undefined}
          onChange={(e) => change({ ...n, label: e.target.value })}
        />
      </label>
      {n.type === 'module' && c.kind === 'composite' && (
        <button type="button" onClick={enter}>
          进入编辑
        </button>
      )}
      {n.type === 'start' && Array.isArray(c.outputs) && (
        <PortFields list={c.outputs} remove={deletePort} change={(outputs) => patch({ outputs })} />
      )}
      {!normal && inputPorts}
      {String(n.type) === 'call' && (
        <fieldset className="agent-ports">
          <legend>工作流调用</legend>
          <label>
            目标工作流
            <select
              value={String(c.workflowId ?? '')}
              onChange={(e) => {
                const workflowId = e.target.value;
                patch({ workflowId });
              }}
            >
              <option value="">请选择目标工作流</option>
              {callChoices.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.name}
                </option>
              ))}
              {!!c.workflowId && !callChoices.some((choice) => choice.id === c.workflowId) && (
                <option value={String(c.workflowId)}>{String(c.workflowId)}（不可用）</option>
              )}
            </select>
          </label>
          {!c.workflowId && <small>选择目标工作流后，节点端口来自目标工作流的入口与出口。</small>}
          {callTarget?.missing && (
            <p className="proj-alert" role="alert">
              找不到目标工作流，请重新选择。
            </p>
          )}
          {callTarget?.resource && (
            <>
              <small>
                公开输入：
                {Object.entries(shape.inputs)
                  .map(([key, type]) => key + ' · ' + type)
                  .join('，') || '无'}
              </small>
              <small>
                公开输出：
                {Object.entries(shape.outputs)
                  .map(([key, type]) => key + ' · ' + type)
                  .join('，') || '无'}
              </small>
            </>
          )}
        </fieldset>
      )}
      {(n.type === 'condition' || c.mode === 'judge') && Array.isArray(c.inputs) && (
        <DecisionFields config={c} models={catalog.models} patch={patch} />
      )}
      {c.mode === 'summary' && (
        <label>
          原编排器
          <select
            aria-label="原编排器"
            value={String(c.ownerNodeId ?? '')}
            onChange={(e) => patch({ ownerNodeId: e.target.value })}
          >
            <option value="">请选择编排器</option>
            {nodes
              .filter((node) => node.config.mode === 'supervisor')
              .map((node) => (
                <option key={node.id} value={node.id}>
                  {supervisorTitle(node.label)}
                </option>
              ))}
            {!nodes.some((node) => node.id === c.ownerNodeId) && !!c.ownerNodeId && (
              <option value={String(c.ownerNodeId)}>{String(c.ownerNodeId)}</option>
            )}
          </select>
          <small>沿用原实例与模型，只输出总结。</small>
        </label>
      )}
      {c.mode === 'supervisor' && <SupervisorFields config={c} catalog={catalog} patch={patch} />}
      {n.type === 'agent' && c.mode !== 'judge' && c.mode !== 'summary' && (
        <>
          <div className={normal ? 'agent-grid' : 'stack'}>
            <label>
              角色模板
              <select
                value={String(c.template ?? '')}
                onChange={(e) => {
                  const row = catalog['agent-templates'].find((r) => r.id === e.target.value);
                  if (c.mode === 'supervisor') {
                    patch({ template: row?.id, prompt: undefined });
                    return;
                  }
                  patch({
                    template: row?.id,
                    definition: row ? undefined : { name: '临时角色', systemPrompt: '请完成所给任务。' },
                    tools: undefined,
                    prompt: undefined,
                    followRole: row ? c.followRole : undefined,
                  });
                }}
              >
                {c.mode !== 'supervisor' && <option value="">临时角色</option>}
                {!!c.template && !catalog['agent-templates'].some((r) => r.id === c.template) && (
                  <option value={String(c.template)}>{String(c.template)}（不可用）</option>
                )}
                {catalog['agent-templates']
                  .filter((r) => c.mode !== 'supervisor' || r.value.agentManage)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.value.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              模型
              <select
                value={c.followRole ? '$role' : String(c.model ?? '')}
                onChange={(e) =>
                  patch({
                    model: e.target.value === '$role' ? undefined : e.target.value || undefined,
                    followRole: e.target.value === '$role' ? true : undefined,
                  })
                }
              >
                <option value="">工程默认</option>
                {!!c.model && !catalog.models.some((m) => m.id === c.model) && (
                  <option value={String(c.model)}>{String(c.model)}（不可用）</option>
                )}
                {!!c.mode && !!c.template && <option value="$role">跟随角色</option>}
                {catalog.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.value.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            本次任务
            <textarea
              className={normal ? 'agent-task' : undefined}
              rows={normal ? 5 : 2}
              value={String(c.task ?? '')}
              onChange={(e) => patch({ task: e.target.value || undefined })}
            />
          </label>
          {!normal && promptOverride}
          <small>输出为最后一条回复的完整正文。空白时自动补写一次。</small>
          {!c.template && (
            <label>
              系统提示词
              <textarea
                value={String((c.definition as Values)?.systemPrompt ?? '')}
                onChange={(e) =>
                  patch({
                    definition: {
                      ...(c.definition as Values),
                      systemPrompt: e.target.value,
                    },
                  })
                }
              />
            </label>
          )}
          {normal && (
            <div className="agent-grid">
              <label>
                执行职责
                <select
                  value={String(c.stage ?? '')}
                  onChange={(e) =>
                    patch({
                      stage: e.target.value || undefined,
                      keepContext: undefined,
                      tools: undefined,
                    })
                  }
                >
                  <option value="">普通任务</option>
                  <option value="integration">代码汇总</option>
                  <option value="review">独立审查</option>
                </select>
              </label>
              {!c.stage && (
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={c.keepContext === true}
                    onChange={(e) => patch({ keepContext: e.target.checked || undefined })}
                  />
                  退回重跑时保留对话
                </label>
              )}
            </div>
          )}
          {normal && inputs && (
            <details className="agent-section" key={n.id + '-ports'}>
              <summary>
                文本端口 <span>{inputs.map((port) => port.label || '未命名').join('、') || '无'}</span>
              </summary>
              {inputPorts}
            </details>
          )}
          {normal && promptOverride && (
            <details className="agent-section" key={n.id + '-prompt'}>
              <summary>
                角色提示词 <span>{c.prompt ? '已覆盖' : '跟随模板'}</span>
              </summary>
              {promptOverride}
            </details>
          )}
          {normal && !c.stage && (
            <details className="agent-section" key={n.id + '-tools'}>
              <summary>
                可用工具{' '}
                <span>
                  {c.template && c.tools === undefined ? '跟随角色' : '已选'} · {bound.length}
                </span>
              </summary>
              <div className="agent-grid">
                {!!c.template && c.tools !== undefined && (
                  <button type="button" onClick={() => patch({ tools: undefined })}>
                    跟随角色工具
                  </button>
                )}
                {types.tools.map((tool) => {
                  return (
                    <label className="choice" key={tool}>
                      <input
                        type="checkbox"
                        checked={bound.includes(tool)}
                        onChange={(e) =>
                          patch({
                            tools: e.target.checked ? [...bound, tool] : bound.filter((v) => v !== tool),
                          })
                        }
                      />
                      {tool}
                    </label>
                  );
                })}
              </div>
            </details>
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
          <label>
            模板文本
            <textarea
              value={String(c.template ?? '')}
              onChange={(e) => patch({ template: e.target.value })}
            />
          </label>
          <small>
            占位符 {'{{name}}'} 自动成为输入端口；{'{{name?}}'} 表示可选。当前输入：
            {Object.keys(shape.inputs).length
              ? Object.entries(shape.inputs)
                  .map(([k, t]) => k + ' · ' + t)
                  .join('，')
              : '无'}
          </small>
        </>
      )}
      {n.type === 'concat' && (
        <label>
          分隔符
          <input value={String(c.separator ?? '')} onChange={(e) => patch({ separator: e.target.value })} />
        </label>
      )}
      {n.type === 'merge' && <small>只传递唯一命中分支的正文，多路同时命中时报告冲突。</small>}
      {n.type === 'wait' && <small>等待已连接的上游全部完成或跳过后继续。</small>}
      {n.type === 'question' && (
        <>
          <label>
            问题
            <textarea
              value={String(c.question ?? '')}
              onChange={(e) => patch({ question: e.target.value })}
            />
          </label>
          <label>
            回答类型
            <select
              value={String(c.type ?? 'text')}
              onChange={(e) => {
                const type = e.target.value;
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
            >
              <option value="text">文本</option>
              <option value="single_select">单选</option>
              <option value="multi_select">多选</option>
            </select>
          </label>
          {String(c.type ?? 'text') !== 'text' && (
            <QuestionOptions
              key={n.id}
              single={c.type === 'single_select'}
              options={Array.isArray(c.options) ? c.options : []}
              change={(options) => patch({ options })}
            />
          )}
          <label>
            标题
            <input value={String(c.title ?? '')} onChange={(e) => patch({ title: e.target.value })} />
          </label>
          <label className="choice">
            <input
              type="checkbox"
              checked={c.required !== false}
              onChange={(e) => patch({ required: e.target.checked })}
            />
            必答
          </label>
          {String(c.type ?? 'text') !== 'text' && (
            <label className="choice">
              <input
                type="checkbox"
                checked={c.allowCustom === true}
                onChange={(e) => patch({ allowCustom: e.target.checked })}
              />
              允许自定义回答
            </label>
          )}
        </>
      )}
      {n.type === 'note' && (
        <label>
          注释内容
          <textarea
            value={String(c.text ?? '')}
            placeholder="仅用于画布说明，不参与执行。"
            onChange={(e) => patch({ text: e.target.value })}
          />
        </label>
      )}
      {n.type === 'confirm' && (
        <>
          <label>
            确认问题
            <textarea
              value={String(c.question ?? '')}
              onChange={(e) => patch({ question: e.target.value })}
            />
          </label>
          <label>
            确认按钮
            <input
              value={String(c.confirmLabel ?? '确认')}
              onChange={(e) => patch({ confirmLabel: e.target.value })}
            />
          </label>
          <label>
            取消按钮
            <input
              value={String(c.cancelLabel ?? '取消')}
              onChange={(e) => patch({ cancelLabel: e.target.value })}
            />
          </label>
          <label>
            标题
            <input value={String(c.title ?? '')} onChange={(e) => patch({ title: e.target.value })} />
          </label>
        </>
      )}
      {n.type === 'subgraph' ? (
        <button type="button" onClick={enter}>
          进入子图
        </button>
      ) : (
        <>
          {!['start', 'end', 'agent', 'module', 'subgraph', 'call'].includes(n.type) && (
            <small className="port-summary">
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
            </small>
          )}
          <details className="advanced">
            <summary>高级设置</summary>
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
          </details>
        </>
      )}
    </fieldset>
  );
}
