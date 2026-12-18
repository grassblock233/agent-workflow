import type { Catalog, Edge, Node, Values } from '@weave/core/public';
import type { NodeCatalog } from '../api/index';
import type { ContextResource } from '../api/projects';
import { isResourcePortType, resolveAgentDefinition } from '../library/agentLogic';
import { contextNodeStats } from '../projects/contextLogic';
import { JsonField } from '../primitives/JsonField';
import { from, ports, to } from './graph';
import {
  resolveCallTarget,
  resolveProjectModuleTarget,
  workflowChoices,
} from './moduleLogic';

export function Properties({
  node: n,
  catalog,
  types,
  contexts,
  change,
  enter,
  connected = {},
  edges = [],
}: {
  node: Node;
  catalog: Catalog;
  types: NodeCatalog;
  contexts?: readonly ContextResource[];
  change: (node: Node) => void;
  enter: () => void;
  connected?: Record<string, boolean>;
  edges?: Edge[];
}) {
  const c = n.config;
  const patch = (v: Values) => change({ ...n, config: { ...c, ...v } });
  const meta = types.nodes.find((t) => t.name === c.name && t.type === n.type);
  const typeInfo = types.nodes.find((t) => t.type === n.type)?.portInfo;
  const shape = ports(n, types);
  const contextStats = String(n.type) === 'context' ? contextNodeStats(c, contexts) : undefined;
  const callTarget =
    String(n.type) === 'call'
      ? resolveCallTarget(c, types.projectWorkflows ?? catalog.workflows)
      : undefined;
  const callChoices =
    String(n.type) === 'call'
      ? workflowChoices(types.projectWorkflows ?? catalog.workflows)
      : [];
  const moduleTarget =
    n.type === 'module' ? resolveProjectModuleTarget(c, types.projectModules) : undefined;
  const projectModule = moduleTarget?.known ? moduleTarget : undefined;
  const agentDefinition = n.type === 'agent' ? resolveAgentDefinition(c, types.agents) : undefined;
  const portDescription = (direction: 'inputs' | 'outputs', key: string): string | undefined => {
    if (agentDefinition) {
      if (direction === 'inputs')
        return (
          agentDefinition.inputs?.find((item) => item.name === key)?.description ??
          agentDefinition.contexts?.find((item) => item.name === key)?.description
        );
      return agentDefinition.outputs?.find((item) => item.name === key)?.description;
    }
    return typeInfo?.[direction]?.[key]?.description;
  };
  const constants = (
    c.constants && typeof c.constants === 'object' && !Array.isArray(c.constants) ? c.constants : {}
  ) as Values;
  const base = (type: string) => type.replace(/\?$/, '');
  // Resource ports are supplied by connections; only literal-capable inputs get constants.
  const constantInputs = Object.entries(shape.inputs).filter(([, type]) => !isResourcePortType(type));
  const constantsAllowed =
    !['start', 'end', 'tool', 'condition', 'subgraph'].includes(n.type) &&
    (n.type !== 'module' || !!projectModule);
  const setConstant = (key: string, value: unknown) => {
    const next = { ...constants };
    if (value === undefined) delete next[key];
    else next[key] = value;
    patch({ constants: Object.keys(next).length ? next : undefined });
  };
  return (
    <>
      <label>
        显示名称
        <input value={n.label ?? ''} onChange={(e) => change({ ...n, label: e.target.value })} />
      </label>
      <small>{n.id}</small>
      {String(n.type) === 'context' && contextStats && (
        <fieldset className="context-props">
          <legend>上下文池信息</legend>
          <div className="context-prop-row">
            <small>名称</small>
            <span>{contextStats.name}</span>
          </div>
          <div className="context-prop-row">
            <small>作用范围</small>
            <span>{contextStats.scopeLabel}</span>
          </div>
          <div className="context-prop-row">
            <small>容量</small>
            <span>{contextStats.capacity} 字符</span>
          </div>
          <div className="context-prop-row">
            <small>Pool ID</small>
            <code>{contextStats.poolId || '未设置'}</code>
          </div>
          <div className="context-prop-row">
            <small>当前内容</small>
            <span>
              {contextStats.pending
                ? '尚未保存到工程；保存工作流或在上下文页保存设置后创建'
                : `${contextStats.entries} 条 · ${contextStats.chars}/${contextStats.capacity} 字`}
            </span>
          </div>
          {(contextStats.warning || contextStats.over) && (
            <p className="proj-alert" role="alert">
              {contextStats.warning || '当前内容已超出容量，请在上下文页压缩或调整容量。'}
            </p>
          )}
          <small>初始内容、自动规则、压缩与条目在右侧卡片的“上下文”页管理；此处仅显示当前统计。</small>
        </fieldset>
      )}
      {String(n.type) === 'call' && (
        <fieldset className="agent-ports">
          <legend>工作流调用</legend>
          <label>
            目标工作流
            <select
              value={String(c.workflowId ?? '')}
              onChange={(e) => {
                const workflowId = e.target.value;
                patch({ workflowId, version: undefined });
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
      {projectModule && (
        <fieldset className="agent-ports">
          <legend>工程模块</legend>
          <div className="agent-port-group">
            <small>模块：</small>
            <span>{projectModule.moduleName || projectModule.name || String(c.name ?? '')}</span>
            <small>
              模块 ID：<code>{String(c.name ?? '')}</code>
            </small>
          </div>
          <label>
            模块版本
            <select
              value={c.implementation == null ? '' : String(c.implementation)}
              onChange={(e) =>
                patch({
                  implementation: e.target.value === '' ? undefined : Number(e.target.value),
                  projectModule: true,
                })
              }
            >
              <option value="">
                跟随最新
                {projectModule.latest != null ? `（当前 v${projectModule.latest}）` : ''}
              </option>
              {projectModule.versions.map((version) => (
                <option key={version} value={String(version)}>
                  固定 v{version}
                </option>
              ))}
              {c.implementation != null &&
                !projectModule.versions.includes(Number(c.implementation)) && (
                  <option value={String(c.implementation)}>
                    v{String(c.implementation)}（不可用）
                  </option>
                )}
            </select>
          </label>
          {projectModule.resource?.value.description && (
            <small>{projectModule.resource.value.description}</small>
          )}
          {projectModule.missing && (
            <p className="proj-alert" role="alert">
              找不到工程模块
              {projectModule.versions.length
                ? `的固定版本 v${String(c.implementation ?? '')}`
                : ''}
              ，当前端口为空；请切换版本或检查模块库。
            </p>
          )}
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
          <small>公开端口随所选版本变化；连线只使用当前版本的公开端口。</small>
        </fieldset>
      )}
      {n.type === 'agent' && (
        <>
          <label>
            角色模板
            <select
              value={
                c.template &&
                c.version != null &&
                c.version !== catalog['agent-templates'].find((r) => r.id === c.template)?.version
                  ? 'pinned/' + String(c.template)
                  : String(c.template ?? '')
              }
              onChange={(e) => {
                if (e.target.value.startsWith('pinned/')) return;
                const row = catalog['agent-templates'].find((r) => r.id === e.target.value);
                change({
                  ...n,
                  config: row
                    ? { template: row.id, version: row.version }
                    : { definition: { name: '临时角色', systemPrompt: '请完成所给任务。' } },
                });
              }}
            >
              <option value="">临时角色</option>
              {!!c.template &&
                c.version != null &&
                c.version !== catalog['agent-templates'].find((r) => r.id === c.template)?.version && (
                  <option value={'pinned/' + String(c.template)}>
                    {catalog['agent-templates'].find((r) => r.id === c.template)?.value.name ??
                      String(c.template)}{' '}
                    · 固定 v{String(c.version)}
                  </option>
                )}
              {catalog['agent-templates'].map((r) => (
                <option key={r.id} value={r.id}>
                  {r.value.name} v{r.version}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="agent-ports">
            <legend>当前角色端口</legend>
            {(['inputs', 'outputs'] as const).map((direction) => (
              <div className="agent-port-group" key={direction}>
                <small>{direction === 'inputs' ? '输入' : '输出'}：</small>
                <ul className="agent-port-list">
                  {Object.entries(shape[direction]).map(([key, type]) => {
                    const description = portDescription(direction, key);
                    return (
                      <li key={key}>
                        <code>{key}</code>
                        <span>{type}</span>
                        {description && <small>{description}</small>}
                      </li>
                    );
                  })}
                  {!Object.keys(shape[direction]).length && <li className="lib-muted">无</li>}
                </ul>
              </div>
            ))}
            <small>
              最终回复固定为 text；正式成果由 Agent 用 finish_task 提交，未提交的必填输出会显示缺项。
              上下文端口需连接到上下文池。
            </small>
          </fieldset>
          {!c.template && (
            <label>
              系统提示词
              <textarea
                value={String((c.definition as Values)?.systemPrompt ?? '')}
                onChange={(e) =>
                  patch({ definition: { ...(c.definition as Values), systemPrompt: e.target.value } })
                }
              />
            </label>
          )}
          <label>
            模型
            <select
              value={String(c.model ?? '')}
              onChange={(e) => patch({ model: e.target.value || undefined })}
            >
              <option value="">角色默认</option>
              {catalog.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.value.name}
                </option>
              ))}
            </select>
          </label>
          <fieldset>
            <legend>可用工具</legend>
            {types.tools.map((tool) => {
              const bound =
                (c.tools as string[]) ??
                catalog['agent-templates'].find((t) => t.id === c.template)?.value.tools ??
                [];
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
          </fieldset>
        </>
      )}
      {n.type === 'module' && meta && !projectModule && (
        <>
          <strong>
            {meta.title} · v{meta.version}
          </strong>
          {Object.entries(meta.form ?? {}).map(([key, field]) => {
            const f = field as Values,
              value = c[key] ?? f.default,
              title = String(f.title ?? key);
            if (f.type === 'boolean')
              return (
                <label key={key} className="choice">
                  <input
                    type="checkbox"
                    checked={value === true}
                    onChange={(e) => patch({ [key]: e.target.checked })}
                  />
                  {title}
                </label>
              );
            if (f.type === 'integer')
              return (
                <label key={key}>
                  {title}
                  <input
                    type="number"
                    min={Number(f.minimum ?? 1)}
                    step={1}
                    value={String(value)}
                    onChange={(e) => patch({ [key]: e.target.value === '' ? '' : Number(e.target.value) })}
                  />
                </label>
              );
            if (f.resource !== 'agent-templates')
              return (
                <JsonField key={key} label={title} value={value} change={(v) => patch({ [key]: v })} />
              );
            if (f.type === 'array')
              return (
                <fieldset key={key}>
                  <legend>{title}</legend>
                  {catalog['agent-templates'].map((row) => {
                    const selected = Array.isArray(value) ? value : [];
                    return (
                      <label key={row.id} className="choice">
                        <input
                          type="checkbox"
                          checked={selected.includes(row.id)}
                          onChange={(e) =>
                            patch({
                              [key]: e.target.checked
                                ? [...selected, row.id]
                                : selected.filter((id) => id !== row.id),
                            })
                          }
                        />
                        {row.value.name}
                      </label>
                    );
                  })}
                </fieldset>
              );
            return (
              <label key={key}>
                {title}
                <select value={String(value)} onChange={(e) => patch({ [key]: e.target.value })}>
                  {catalog['agent-templates'].map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.value.name} · v{row.version}
                    </option>
                  ))}
                </select>
              </label>
            );
          })}
          <small>
            输入{' '}
            {Object.entries(meta.inputs)
              .map(([key, type]) => key + ' · ' + type)
              .join('，')}
          </small>
          <small>
            输出{' '}
            {Object.entries(meta.outputs)
              .map(([key, type]) => key + ' · ' + type)
              .join('，')}
          </small>
        </>
      )}
      {n.type === 'tool' && (
        <>
          <small>参数名 · {Object.keys(meta?.form?.properties ?? {}).join('、')}</small>
          <JsonField label="固定参数" value={c.arguments ?? {}} change={(v) => patch({ arguments: v })} />
          <JsonField
            label="由连线提供的输入端口"
            value={c.inputs ?? {}}
            change={(v) => patch({ inputs: v })}
          />
        </>
      )}
      {n.type === 'condition' && (
        <>
          <small>可用运算符 · {types.operators.join('、')}</small>
          <JsonField label="比较条件" value={c.predicate} change={(v) => patch({ predicate: v })} />
        </>
      )}
      {(n.type === 'input' || n.type === 'file' || n.type === 'directory') && (
        <>
          <label>
            输入名称
            <input value={String(c.name ?? '')} onChange={(e) => patch({ name: e.target.value })} />
          </label>
          <label>
            说明
            <input
              value={String(c.description ?? '')}
              onChange={(e) => patch({ description: e.target.value })}
            />
          </label>
          {n.type === 'input' && (
            <label>
              输入类型
              <select
                value={String(c.inputType ?? 'String')}
                onChange={(e) => patch({ inputType: e.target.value })}
              >
                <option value="String">文本</option>
                <option value="Number">数字</option>
                <option value="Boolean">布尔</option>
                <option value="JSON">JSON</option>
              </select>
            </label>
          )}
          <label>
            默认值
            {base(
              String(
                c.inputType ??
                  (n.type === 'file' ? 'File' : n.type === 'directory' ? 'Directory' : 'String'),
              ),
            ) === 'Boolean' ? (
              <input
                type="checkbox"
                checked={c.defaultValue === true}
                onChange={(e) => patch({ defaultValue: e.target.checked })}
              />
            ) : ['Number'].includes(base(String(c.inputType ?? ''))) ? (
              <input
                type="number"
                value={c.defaultValue === undefined ? '' : String(c.defaultValue)}
                onChange={(e) =>
                  patch({ defaultValue: e.target.value === '' ? undefined : Number(e.target.value) })
                }
              />
            ) : ['JSON'].includes(base(String(c.inputType ?? ''))) ? (
              <JsonField
                label=""
                value={c.defaultValue ?? null}
                change={(value) => patch({ defaultValue: value })}
              />
            ) : (
              <input
                value={String(c.defaultValue ?? '')}
                onChange={(e) => patch({ defaultValue: e.target.value })}
              />
            )}
          </label>
          <label className="choice">
            <input
              type="checkbox"
              checked={c.required !== false}
              onChange={(e) => patch({ required: e.target.checked })}
            />
            运行表单必填
          </label>
          <label>
            排序
            <input
              type="number"
              value={c.order === undefined ? '' : String(c.order)}
              onChange={(e) => patch({ order: e.target.value === '' ? undefined : Number(e.target.value) })}
            />
          </label>
          <small>顶层输入节点会汇总进一次运行的入口表单；同名字段用节点标识区分。</small>
        </>
      )}
      {n.type === 'text' && (
        <label>
          文本内容
          <textarea value={String(c.value ?? '')} onChange={(e) => patch({ value: e.target.value })} />
        </label>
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
      {n.type === 'result' && <small>运行时显示连入的文本或 JSON 值；未连线的可选输入被忽略。</small>}
      {n.type === 'concat' && (
        <label>
          分隔符
          <input value={String(c.separator ?? '')} onChange={(e) => patch({ separator: e.target.value })} />
        </label>
      )}
      {n.type === 'extract' && (
        <label>
          JSON 路径
          <input
            value={String(c.path ?? '')}
            placeholder="例如 data.items[0].name"
            onChange={(e) => patch({ path: e.target.value })}
          />
        </label>
      )}
      {n.type === 'branch' && (
        <>
          <JsonField
            label="分支条件（名称与 predicate 数组）"
            value={c.cases ?? []}
            change={(value) => patch({ cases: value })}
          />
          <label>
            未匹配出口
            <input
              value={String(c.fallback ?? 'none')}
              onChange={(e) => patch({ fallback: e.target.value })}
            />
          </label>
          <small>从分支输出连线时，在连线表单选择对应分支出口；未设置出口时连线始终激活。</small>
        </>
      )}
      {(n.type === 'merge' || n.type === 'wait' || n.type === 'loop') && (
        <small>
          {n.type === 'merge'
            ? '等待所有未被跳过、已连接的入线，再向下游传递收到的值。'
            : n.type === 'wait'
              ? '等待已连接的上游全部完成或跳过后继续。'
              : '循环体标记；反馈连线从条件节点返回循环入口。'}
        </small>
      )}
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
            <select value={String(c.type ?? 'text')} onChange={(e) => patch({ type: e.target.value })}>
              <option value="text">文本</option>
              <option value="single_select">单选</option>
              <option value="multi_select">多选</option>
            </select>
          </label>
          {String(c.type ?? 'text') !== 'text' && (
            <JsonField
              label="选项（[{label, recommended?}]）"
              value={c.options ?? []}
              change={(value) => patch({ options: value })}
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
      {constantsAllowed && constantInputs.length > 0 && (
          <fieldset>
            <legend>输入常量</legend>
            <small>连线优先于常量；未连接的必填输入可以在这里提供固定值。</small>
            {constantInputs.map(([key, type]) => {
              const isConnected = connected[key] === true;
              if (isConnected)
                return (
                  <small key={key}>
                    {key} · {type}：由连线提供
                  </small>
                );
              const value = constants[key];
              const baseType = base(type);
              return (
                <div className="constant-row" key={key}>
                  <label>
                    {key} · {type}
                    {['String', 'File', 'Directory'].includes(baseType) ? (
                      <input
                        value={value === undefined ? '' : String(value)}
                        onChange={(e) =>
                          setConstant(key, e.target.value === '' ? undefined : e.target.value)
                        }
                      />
                    ) : baseType === 'Number' ? (
                      <input
                        type="number"
                        value={value === undefined ? '' : String(value)}
                        onChange={(e) =>
                          setConstant(key, e.target.value === '' ? undefined : Number(e.target.value))
                        }
                      />
                    ) : baseType === 'Boolean' ? (
                      <input
                        type="checkbox"
                        checked={value === true}
                        onChange={(e) => setConstant(key, e.target.checked)}
                      />
                    ) : (
                      <JsonField
                        label=""
                        value={value === undefined ? null : value}
                        change={(next) => setConstant(key, next)}
                      />
                    )}
                  </label>
                  {Object.hasOwn(constants, key) && (
                    <button type="button" onClick={() => setConstant(key, undefined)}>
                      清除常量
                    </button>
                  )}
                </div>
              );
            })}
          </fieldset>
        )}
      {n.type === 'subgraph' ? (
        <button onClick={enter}>进入子图</button>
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
                for (const p of [v.inputs, v.outputs])
                  if (
                    p != null &&
                    (!p ||
                      typeof p !== 'object' ||
                      Array.isArray(p) ||
                      Object.values(p).some((t) => typeof t !== 'string'))
                  )
                    throw Error();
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
    </>
  );
}
