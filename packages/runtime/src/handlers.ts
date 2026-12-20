import { executeTeam, executionStage, verifyDecision } from '@weave/workflow-modules';
import { agentOutputs, agentPorts, binding } from '@weave/agent-node';
import { askUser } from '@weave/tool-ask-user';
import { createShellTools } from '@weave/tool-shell';
import { createFileTools } from '@weave/tool-file';
import { Registry } from '@weave/tool';
import {
  discussionPorts,
  textTool,
  binaryShape,
  textHandlers,
  prepareTextGraph,
  hasTextPorts,
  type TextGraph,
  textParameters,
  type Handler,
  type Kind,
  type Node,
  type Ports,
  type Values,
  type Graph,
  validate,
  kinds,
  endpoints,
} from '@weave/workflow';
import type { Catalog, NodeType } from '@weave/contracts';
import { definition, modelFor, type Runtime } from './runtime';
import { builtins } from './catalog';
import { baseHandler } from './base-nodes';
import { agentTask } from './agent-helpers';
import { resolveProjectModule, resolveProjectWorkflow } from './calls';

export type Extensions = {
  strictForms?: boolean;
  stages?: (runtime: Runtime) => Record<string, Handler>;
  modules?: (runtime?: Runtime) => Record<string, Handler>;
  records?: Record<string, (v: unknown) => boolean>;
};
const toolRegistry = new Registry([
  ...createFileTools({ cwd: '.' }, undefined, 'workflow'),
  askUser(),
  ...createShellTools({
    cwd: '.',
    stream: () => ({ write: (s) => s, end: () => '' }),
    owner: { id: 'catalog', notify() {} },
  }).tools,
]);
function standaloneParameters(name: string) {
  const tool = toolRegistry.get(name);
  if (!tool || name === 'shell_stop') throw Error('UNKNOWN_INDEPENDENT_TOOL ' + name);
  const schema = tool.definition.parameters;
  return textParameters(name, schema);
}
const tools = new Map(
  builtins.filter((name) => name !== 'shell_stop').map((name) => [name, standaloneParameters(name)]),
);
function standaloneBinding(node: Node) {
  return textTool(node, { tools }, node.id);
}

export function compileWorkflow(catalog: Catalog, graph: Graph, mode: 'draft' | 'run' = 'run') {
  if (!hasTextPorts(graph)) return;
  const workflows = new Map(
    (catalog.projectWorkflows ?? catalog.workflows).map((row) => [row.id, row.value.graph as TextGraph]),
  );
  return prepareTextGraph(graph as TextGraph, { tools, workflows }, mode);
}
export function handlers(c: Catalog, ext: Extensions = {}, rt?: Runtime) {
  const modules = ext.modules?.(rt) ?? {};
  const handler = (node: Node): Handler => {
    if ((node.type === 'wait' || node.type === 'merge') && node.config.textJoin === true)
      return textHandlers()(node);
    if (rt?.job.run && ext.stages && node.config.projectModule !== true) {
      const stages = ext.stages(rt);
      const key =
        node.type === 'agent' && node.config.execution
          ? 'task-agent'
          : node.type === 'module'
            ? String(node.config.name)
            : '';
      if (Object.hasOwn(stages, key)) return stages[key];
    }
    if (
      node.config.execution !== undefined ||
      (node.type === 'module' &&
        node.config.projectModule !== true &&
        [
          'task-prepare',
          'task-collect',
          'task-agent',
          'design-check',
          'design-author',
          'design-commit',
          'plan-prepare',
          'plan-author',
          'plan-verify',
        ].includes(String(node.config.name)))
    )
      throw Error('INTERNAL_STAGE');
    const base = baseHandler(node, rt);
    if (base) return base;
    if (node.type === 'agent' && node.config.mode === 'judge' && node.config.binary === true) {
      const model = modelFor(c, {
        name: '判断',
        systemPrompt: '',
        model: node.config.model as string | undefined,
      });
      return {
        version: 1,
        ports: (config) => binaryShape(config.inputs as Ports, config.passThrough),
        validate: () => rt?.checkModelForValidation(model),
        execute: async (ctx) => verifyDecision(rt!,ctx,await rt!.judge(ctx, model)),
      };
    }
    if (node.type === 'agent' && (node.config.mode==='supervisor'||node.config.mode==='summary')){
      return {
        version:1,
        ports:()=>({inputs:node.config.inputs as Ports,outputs:{text:'String'}}),
        validate(){
          if(node.config.mode==='summary')return;
          const role=definition(c,node.config);
          if(!role.agentManage)throw Error('MANAGEMENT_REQUIRED');
          if(!node.config.followRole&&!node.config.model)delete role.model;
          const model=modelFor(c,role);
          rt?.checkModelForValidation(model);
          if(model.tools===false)throw Error('TOOLS_NOT_SUPPORTED');
          for(const template of (node.config.participants as string[]|undefined)??['executor'])
            definition(c,{template});
        },
        execute:(ctx)=>executeTeam(rt!,ctx),
      };
    }
    if (node.type === 'agent' && node.config.mode === 'normal') {
      const d = definition(c, node.config);
      const model = modelFor(c,d);
      return {
        version:1,
        ports:()=>({inputs:node.config.inputs as Ports,outputs:{text:'String'}}),
        validate() {
          binding(d, model, toolRegistry);
          rt?.checkModelForValidation(model);
          for (const name of d.tools ?? []) if (rt?.policy(name)==='deny') throw Error('TOOL_REVOKED '+name);
        },
        async execute(ctx) {
          const parts=[String(node.config.task ?? '按角色职责完成任务，输出完整的最终正文。')];
          for (const p of node.config.materials as {id:string;label:string}[]) {
            if (!Object.hasOwn(ctx.input,p.id)) continue;
            const text=String(ctx.input[p.id]);
            parts.push('输入材料 '+JSON.stringify(p.label)+'（'+text.length+' 个 UTF-16 码元）\n'+text);
          }
          if(node.config.stage)return executionStage(rt!,ctx,d,parts.join('\n\n'));
          const {agent,outcome}=await rt!.agent(ctx,{key:'agent', task:parts.join('\n\n'),definition:d,requireFinalText:true,nodeMemory:true});
          if (['completed','failed','blocked'].includes(outcome.status) && !(await rt!.release(agent,ctx.slot.id)))
            return {status:'failed',reason:'CLEANUP_UNCONFIRMED'};
          return outcome.status==='completed'?{status:'completed',output:{text:outcome.output.text}}:outcome;
        },
      };
    }
    if (node.type === 'agent')
      return {
        version: 1,
        ports: (config) => agentPorts(definition(c, config)),
        validate(config) {
          if (config.version !== undefined) throw Error('INVALID_VERSION');
          if (Boolean(config.template) === Boolean(config.definition)) throw Error('INVALID_AGENT_SOURCE');
          const d = definition(c, config);
          const model = modelFor(c, d);
          binding(d, model, toolRegistry);
          if (rt) {
            rt.checkModelForValidation(model);
            for (const name of d.tools ?? [])
              if (rt.policy(name) === 'deny') throw Error('TOOL_REVOKED ' + name);
          }
        },
        async execute(ctx) {
          const d = definition(c, node.config);
          const { task } = agentTask(d, ctx.input);
          const { agent, outcome } = await rt!.agent(ctx, {
            key: 'agent',
            nodeMemory: true,
            task,
            definition: d,
          });
          if (
            ['completed', 'failed', 'blocked'].includes(outcome.status) &&
            !(await rt!.release(agent, ctx.slot.id))
          )
            return { status: 'failed', reason: 'CLEANUP_UNCONFIRMED' };
          if (outcome.status === 'completed')
            return {
              status: 'completed',
              output: agentOutputs(d, outcome.output.text as string | undefined, outcome.output.data),
            };
          return outcome;
        },
      };
    if (node.type === 'call') {
      const target = resolveProjectWorkflow(c, node.config?.workflowId);
      const graph = target.value?.graph as Graph;
      if (!graph || typeof graph !== 'object' || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges))
        throw Error('INVALID_WORKFLOW_GRAPH ' + target.id);
      let ports: { inputs: Ports; outputs: Ports };
      try {
        ports = endpoints(graph);
      } catch {
        throw Error('INVALID_WORKFLOW_GRAPH ' + target.id);
      }
      return {
        version: target.version,
        title: target.value.name || target.id,
        auto: true,
        ports: () => ports,
        validate(config) {
          if (config.version !== undefined) throw Error('INVALID_VERSION');
          for (const key of Object.keys(config))
            if (!['workflowId', 'constants'].includes(key)) throw Error('INVALID_CALL_FIELD ' + key);
          if (typeof config.workflowId !== 'string' || !config.workflowId.trim())
            throw Error('INVALID_WORKFLOW');
          if (
            config.constants !== undefined &&
            (!config.constants || typeof config.constants !== 'object' || Array.isArray(config.constants))
          )
            throw Error('INVALID_CONSTANTS');
        },
        execute: (ctx) => ({
          status: 'expand',
          graph,
          input: ctx.input,
          version: target.version,
        }),
      };
    }
    if (node.type === 'tool' && node.config.params !== undefined) {
      const binding = standaloneBinding(node);
      return {
        version: 1,
        ports: () => ({ inputs: binding.inputs, outputs: { text: 'String' } }),
        validate() {
          if (rt?.policy(binding.name) === 'deny') throw Error('TOOL_REVOKED ' + binding.name);
        },
        execute: (ctx) => rt!.independent(ctx, binding.args(ctx.input)),
      };
    }
    if (node.type === 'tool')
      return {
        version: 1,
        ports: (config) => ({
          inputs: (config.inputs as Ports) ?? {},
          outputs: { result: 'JSON', text: 'String' },
        }),
        validate(config) {
          const name = String(config.name);
          if (
            !builtins.includes(name) ||
            name === 'shell_stop' ||
            (name === 'shell' && (config.arguments as Values)?.background)
          )
            throw Error('UNKNOWN_INDEPENDENT_TOOL ' + name);
          if (rt?.policy(name) === 'deny') throw Error('TOOL_REVOKED ' + name);
          const params = toolRegistry.get(name)!.definition.parameters;
          const fields = Object.keys(params.properties as Values);
          for (const k of [...Object.keys(config.arguments ?? {}), ...Object.keys(config.inputs ?? {})])
            if (!fields.includes(k)) throw Error('INVALID_ARGUMENT ' + k);
          for (const k of params.required as string[])
            if (!Object.hasOwn(config.arguments ?? {}, k) && !Object.hasOwn(config.inputs ?? {}, k))
              throw Error('MISSING_ARGUMENT ' + k);
        },
        execute: (ctx) => rt!.independent(ctx),
      };
    if (node.type==='module' && node.config.kind==='atomic') {
      const chat=modules['group-chat'];
      if (!chat || !['group-chat','review-panel'].includes(String(node.config.name))) throw Error('UNKNOWN_DISCUSSION');
      return {
        version:1,ports:discussionPorts,
        validate(config) {
          for(const id of [config.host as string,...(config.participants as string[]??[])]) {
            const role=definition(c,{template:id});
            const model=modelFor(c,{...role,model:(id===config.host?config.model:(config.participantModels as Values)?.[id]) as string|undefined});
            rt?.checkModelForValidation(model);
            if(id===config.host && model.tools===false) throw Error('TOOLS_NOT_SUPPORTED '+id);
          }
        },
        execute:chat.execute,
      };
    }
    if (node.type === 'module') {
      if (node.config?.implementation !== undefined || node.config?.version !== undefined)
        throw Error('INVALID_VERSION');
      const projectModule = resolveProjectModule(c, node.config?.name);
      if (projectModule) {
        const graph = projectModule.graph;
        let ports: { inputs: Ports; outputs: Ports };
        try {
          ports = endpoints(graph);
        } catch {
          throw Error('INVALID_MODULE_GRAPH ' + projectModule.id);
        }
        return {
          version: projectModule.version,
          title: projectModule.value.name || projectModule.id,
          auto: true,
          ports: () => ports,
          validate(config) {
            for (const key of Object.keys(config))
              if (!['name', 'projectModule', 'constants'].includes(key))
                throw Error('INVALID_MODULE_FIELD ' + key);
            if (typeof config.name !== 'string' || config.name.trim() !== projectModule.id)
              throw Error('INVALID_MODULE_FIELD name');
            if (config.projectModule !== undefined && typeof config.projectModule !== 'boolean')
              throw Error('INVALID_MODULE_FIELD projectModule');
            if (
              config.constants !== undefined &&
              (!config.constants || typeof config.constants !== 'object' || Array.isArray(config.constants))
            )
              throw Error('INVALID_CONSTANTS');
          },
          execute: (ctx) => ({
            status: 'expand',
            graph,
            input: ctx.input,
            version: projectModule.version,
          }),
        };
      }
    }
    if (node.type === 'module' && Object.hasOwn(modules, String(node.config.name))) {
      const handler = modules[String(node.config.name)];
      if (!ext.strictForms) return handler;
      return {
        ...handler,
        validate(config) {
          handler.validate?.(config);
          const form = handler.form ?? {};
          for (const key of Object.keys(config))
            if (!['name'].includes(key) && !Object.hasOwn(form, key))
              throw Error('INVALID_MODULE_FIELD ' + key);
          for (const [k, desc] of Object.entries(form)) {
            const field = desc as Values,
              value = config[k] ?? field.default;
            if (field.resource !== 'agent-templates') continue;
            for (const template of field.type === 'array' ? (value as string[]) : [value]) {
              if (typeof template !== 'string' || !template) throw Error('INVALID_TEMPLATE ' + k);
              const role = definition(c, { template }),
                model = modelFor(c, role);
              rt?.checkModelForValidation(model);
              if (model.tools === false) throw Error('TOOLS_NOT_SUPPORTED ' + template);
              binding(role, model, toolRegistry);
            }
          }
        },
      };
    }
    throw Error('UNKNOWN_HANDLER ' + node.config.name);
  };
  return handler;
}
export function checkGraph(c: Catalog, g: Graph, ext: Extensions, rt?: Runtime) {
  return validate(g, handlers(c, ext, rt), ext.records);
}
export function checkGraphMode(
  c: Catalog,
  g: Graph,
  ext: Extensions,
  rt?: Runtime,
  mode: 'run' | 'draft' = 'run',
) {
  return validate(g, handlers(c, ext, rt), ext.records, 'root', mode);
}
export function types(ext: Extensions): NodeType[] {
  const titles: Partial<Record<Kind, string>> = {
    start: '入口',
    end: '出口',
    condition: '条件',
    agent: 'Agent',
    subgraph: '子图',
    input: '用户输入',
    file: '文件',
    directory: '目录',
    text: '文本',
    template: '文本模板',
    result: '结果展示',
    concat: '文本拼接',
    extract: 'JSON 提取',
    branch: '分支',
    merge: '合并',
    wait: '等待',
    loop: '循环',
    question: '提问',
    confirm: '人工确认',
    note: '注释',
  };
  const implemented: Kind[] = ['start', 'end', 'condition', 'agent', 'subgraph'];
  const base: NodeType[] = [
    {
      type: 'memory',
      name: 'memory',
      title: '记忆池',
      version: 1,
      inputs: {},
      outputs: {},
      defaults: { name: '记忆池 1', maxEntries: 20, maxChars: 5000 },
    },
    {
      type: 'input',
      name: 'input',
      title: '用户输入',
      version: 1,
      inputs: {},
      outputs: { value: 'String' },
      defaults: {
        name: '输入',
        description: '',
        defaultValue: '',
        required: true,
        order: 0,
        inputType: 'String',
      },
      portInfo: { outputs: { value: { description: '本次运行填写的值' } } },
    },
    {
      type: 'file',
      name: 'file',
      title: '文件',
      version: 1,
      inputs: {},
      outputs: { value: 'File' },
      defaults: { name: '文件', description: '', required: true, order: 0 },
      portInfo: {
        outputs: { value: { description: '经授权核对的真实文件路径' } },
      },
    },
    {
      type: 'directory',
      name: 'directory',
      title: '目录',
      version: 1,
      inputs: {},
      outputs: { value: 'Directory' },
      defaults: { name: '目录', description: '', required: true, order: 0 },
      portInfo: {
        outputs: { value: { description: '经授权核对的真实目录路径' } },
      },
    },
    {
      type: 'text',
      name: 'text',
      title: '文本',
      version: 1,
      inputs: {},
      outputs: { text: 'String' },
      defaults: { value: '' },
      portInfo: { outputs: { text: { description: '固定文本值' } } },
    },
    {
      type: 'template',
      name: 'template',
      title: '文本模板',
      version: 1,
      inputs: {},
      outputs: { text: 'String' },
      defaults: { template: '{{value}}' },
      portInfo: { outputs: { text: { description: '替换占位符后的文本' } } },
    },
    {
      type: 'result',
      name: 'result',
      title: '结果展示',
      version: 1,
      inputs: { text: 'String?', data: 'JSON?' },
      outputs: {},
      defaults: { inputs: { text: 'String?', data: 'JSON?' } },
      portInfo: {
        inputs: {
          text: { description: '要显示的文本' },
          data: { description: '要显示的 JSON 值' },
        },
      },
    },
    {
      type: 'concat',
      name: 'concat',
      title: '文本拼接',
      version: 1,
      inputs: { a: 'String', b: 'String' },
      outputs: { text: 'String' },
      defaults: { inputs: { a: 'String', b: 'String' }, separator: '' },
      portInfo: {
        inputs: {
          a: { description: '第一段文本' },
          b: { description: '第二段文本' },
        },
        outputs: { text: { description: '按分隔符拼接后的文本' } },
      },
    },
    {
      type: 'extract',
      name: 'extract',
      title: 'JSON 提取',
      version: 1,
      inputs: { value: 'JSON' },
      outputs: { value: 'JSON', text: 'String' },
      defaults: { path: '' },
      portInfo: {
        inputs: { value: { description: '待提取的 JSON 值' } },
        outputs: {
          value: { description: '路径命中的 JSON 值' },
          text: { description: '命中值的文本形式' },
        },
      },
    },
    {
      type: 'branch',
      name: 'branch',
      title: '分支',
      version: 1,
      inputs: { value: 'String' },
      outputs: { value: 'String', result: 'String' },
      defaults: {
        inputs: { value: 'String' },
        cases: [
          {
            name: 'yes',
            predicate: { op: 'eq', input: 'value', value: 'yes' },
          },
        ],
        fallback: 'no',
      },
      portInfo: {
        inputs: { value: { description: '参与判断的值' } },
        outputs: {
          value: { description: '原样传递的判断值' },
          result: { description: '命中的分支名称，供连线选择出口' },
        },
      },
    },
    {
      type: 'merge',
      name: 'merge',
      title: '合并',
      version: 1,
      inputs: { a: 'String?', b: 'String?' },
      outputs: { a: 'String?', b: 'String?' },
      defaults: { inputs: { a: 'String?', b: 'String?' } },
      portInfo: {
        inputs: {
          a: { description: '第一个分支的结果' },
          b: { description: '第二个分支的结果' },
        },
      },
    },
    {
      type: 'wait',
      name: 'wait',
      title: '等待',
      version: 1,
      inputs: { a: 'String?', b: 'String?' },
      outputs: { a: 'String?', b: 'String?' },
      defaults: { inputs: { a: 'String?', b: 'String?' } },
      portInfo: {
        inputs: {
          a: { description: '第一个前置结果' },
          b: { description: '第二个前置结果' },
        },
      },
    },
    {
      type: 'loop',
      name: 'loop',
      title: '循环',
      version: 1,
      inputs: { a: 'String?', b: 'String?' },
      outputs: { a: 'String?', b: 'String?' },
      defaults: { inputs: { a: 'String?', b: 'String?' } },
      portInfo: {
        inputs: {
          a: { description: '循环入口传递的值' },
          b: { description: '循环入口传递的第二个值' },
        },
      },
    },
    {
      type: 'question',
      name: 'question',
      title: '提问',
      version: 1,
      inputs: {},
      outputs: { answer: 'String' },
      defaults: {
        question: '请输入回答',
        type: 'text',
        required: true,
        title: '需要你的回答',
      },
      portInfo: { outputs: { answer: { description: '用户提交的回答文本' } } },
    },
    {
      type: 'note',
      name: 'note',
      title: '注释',
      version: 1,
      inputs: {},
      outputs: {},
      defaults: { text: '' },
      portInfo: {},
    },
    {
      type: 'confirm',
      name: 'confirm',
      title: '人工确认',
      version: 1,
      inputs: {},
      outputs: { confirmed: 'Boolean', answer: 'String' },
      defaults: {
        question: '是否继续？',
        confirmLabel: '确认',
        cancelLabel: '取消',
        title: '请确认',
      },
      portInfo: {
        outputs: {
          confirmed: { description: '用户是否选择确认' },
          answer: { description: '用户选择的按钮文字' },
        },
      },
    },
    {
      type: 'call',
      name: 'call',
      title: '工作流调用',
      version: 1,
      inputs: {},
      outputs: {},
      defaults: { workflowId: '' },
    },
  ];
  const result: NodeType[] = kinds
    .filter((type) => implemented.includes(type))
    .map((type) => ({
      type,
      name: type,
      title: titles[type]!,
      version: 1,
      inputs: type === 'agent' ? ({ task: 'String' } as Ports) : {},
      outputs: type === 'agent' ? ({ text: 'String', data: 'JSON' } as Ports) : {},
    }));
  result.push(...base);
  for (const d of toolRegistry.definitions())
    if (d.name !== 'shell_stop')
      result.push({
        type: 'tool',
        name: d.name,
        title: d.name,
        version: 1,
        inputs: {},
        outputs: { result: 'JSON', text: 'String' },
        form: d.parameters,
      });
  for (const [name, m] of Object.entries(ext.modules?.() ?? {}))
    result.push({
      type: 'module',
      name,
      title: m.title ?? name,
      version: m.version,
      form: m.form,
      defaults: Object.fromEntries(
        Object.entries(m.form ?? {}).map(([key, field]) => [key, (field as Values).default]),
      ),
      ...m.ports({}),
    });
  return result;
}
