import { executeTeam, executionStage, verifyDecision } from '@weave/workflow-modules';
import { binding } from '@weave/agent-node';
import { askUser } from '@weave/tool-ask-user';
import { createShellTools } from '@weave/tool-shell';
import { createFileTools } from '@weave/tool-file';
import { Registry } from '@weave/tool';
import {
  discussionPorts,
  textTool,
  binaryShape,
  prepareTextGraph,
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
} from '@weave/workflow';
import type { Catalog, NodeType } from '@weave/contracts';
import { definition, modelFor, type Runtime } from './runtime';
import { builtins } from './catalog';
import { baseHandler } from './base-nodes';

export type Extensions = {
  modules?: (runtime?: Runtime) => Record<string, Handler>;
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

export function compileWorkflow(catalog: Catalog, graph: Graph, mode: 'draft' | 'run' = 'run', workflowId?: string) {
  const workflows = new Map(
    (catalog.projectWorkflows ?? catalog.workflows).map((row) => [row.id, row.value.graph as TextGraph]),
  );
  if (workflowId) workflows.set(workflowId, graph as TextGraph);
  return prepareTextGraph(graph as TextGraph, { tools, workflows }, mode);
}
export function handlers(c: Catalog, ext: Extensions = {}, rt?: Runtime) {
  const modules = ext.modules?.(rt) ?? {};
  const handler = (node: Node): Handler => {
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
    if (node.type === 'agent' && node.config.mode==='supervisor'){
      return {
        version:1,
        ports:()=>({inputs:node.config.inputs as Ports,outputs:{text:'String'}}),
        validate(){
          const role=definition(c,node.config);
          if(!role.agentManage)throw Error('MANAGEMENT_REQUIRED');
          if(!node.config.followRole&&!node.config.model)delete role.model;
          const model=modelFor(c,role);
          rt?.checkModelForValidation(model);
          if(model.tools===false)throw Error('TOOLS_NOT_SUPPORTED');
          for(const template of (node.config.participants as string[]|undefined)??['executor'])
            definition(c,{template});
          for(const id of (node.config.models as string[]|undefined)??[]){
            const permitted=modelFor(c,{name:'成员',systemPrompt:'',model:id});
            rt?.checkModelForValidation(permitted);
            if(permitted.tools===false) throw Error('TOOLS_NOT_SUPPORTED '+id);
          }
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
          if(node.config.stage && model.tools===false) throw Error('TOOLS_NOT_SUPPORTED '+node.id);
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
          const retain = node.config.keepContext === true;
          const scope = JSON.stringify([ctx.run.id, ctx.frame.id, node.id]);
          const previous = retain ? Object.values(rt!.job.agents).find(a => a.scope === scope) : undefined;
          const {agent, outcome} = await rt!.agent(ctx, {
            key:'agent', task:parts.join('\n\n'), definition:d, requireFinalText:true, nodeMemory:true,
            ...(retain ? {frameOwner:node.id,reuse:previous?.id} : {}),
          });
          if ((['failed','blocked'].includes(outcome.status) || (!retain && outcome.status==='completed'))
            && !(await rt!.release(agent,agent.scope)))
            return {status:'failed',reason:'CLEANUP_UNCONFIRMED'};
          return outcome.status==='completed'?{status:'completed',output:{text:outcome.output.text}}:outcome;
        },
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
    if (node.type==='module' && node.config.kind==='atomic') {
      const chat=modules['group-chat'];
      if (!chat || !['group-chat','review-panel'].includes(String(node.config.name))) throw Error('UNKNOWN_DISCUSSION');
      return {
        version: chat.version, ports: discussionPorts,
        validate(config) {
          const check = (id:string, follow:boolean, override:unknown) => {
            const role=definition(c,{template:id});
            const model=modelFor(c,{...role,model:follow?role.model:override as string|undefined});
            rt?.checkModelForValidation(model);
            if(model.tools===false) throw Error('TOOLS_NOT_SUPPORTED '+id);
          };
          check(String(config.host),config.followRole===true,config.model);
          for(const id of config.participants as string[]??[])
            check(id,(config.participantFollowRoles as string[]??[]).includes(id),(config.participantModels as Values)?.[id]);
        },
        recovery: chat.recovery, executorVersion: chat.executorVersion,
        execute:chat.execute,
      };
    }
    throw Error('UNKNOWN_HANDLER ' + node.config.name);
  };
  return handler;
}
export function checkGraph(c: Catalog, g: Graph, ext: Extensions, rt?: Runtime) {
  return validate(g, handlers(c, ext, rt), {});
}
export function checkGraphMode(
  c: Catalog,
  g: Graph,
  ext: Extensions,
  rt?: Runtime,
  mode: 'run' | 'draft' = 'run',
) {
  return validate(g, handlers(c, ext, rt), {}, 'root', mode);
}
export function types(ext: Extensions): NodeType[] {
  const titles: Partial<Record<Kind, string>> = {
    start: '入口',
    end: '出口',
    condition: '条件',
    agent: 'Agent',
    template: '文本模板',
    merge: '合并',
    wait: '等待',
    question: '提问',
    confirm: '人工确认',
    note: '注释',
  };
  const implemented: Kind[] = ['start', 'end', 'condition', 'agent'];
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
      defaults: {value:''},
      portInfo:{outputs:{value:{description:'已保存的输入正文'}}},
    },
    {
      type: 'constant',
      name: 'constant',
      title: '常量',
      version: 1,
      inputs: {},
      outputs: { value: 'String' },
      defaults: { value: '' },
      portInfo: { outputs: { value: { description: '原样输出保存的固定文本' } } },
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
      type: 'concat',
      name: 'concat',
      title: '文本拼接',
      version: 1,
      inputs: { a: 'String', b: 'String' },
      outputs: { text: 'String' },
      defaults: { inputs: [{id:'a',label:'甲'},{id:'b',label:'乙'}], separator: '' },
      portInfo: {
        inputs: {
          a: { description: '第一段文本' },
          b: { description: '第二段文本' },
        },
        outputs: { text: { description: '按分隔符拼接后的文本' } },
      },
    },
    {
      type: 'merge',
      name: 'merge',
      title: '合并',
      version: 1,
      inputs: { a: 'String?', b: 'String?' },
      outputs: { text: 'String' },
      defaults: { inputs: [{id:'a',label:'甲',required:false},{id:'b',label:'乙',required:false}] },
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
      defaults: { inputs: [{id:'a',label:'甲'},{id:'b',label:'乙'}] },
      portInfo: {
        inputs: {
          a: { description: '第一个前置结果' },
          b: { description: '第二个前置结果' },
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
      outputs: { answer: 'String' },
      defaults: {
        question: '是否继续？',
        confirmLabel: '确认',
        cancelLabel: '取消',
        title: '请确认',
      },
      portInfo: {
        outputs: {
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
      outputs: type === 'agent' ? ({ text: 'String' } as Ports) : {},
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
        outputs: { text: 'String' },
        form: d.parameters,
      });
  if (ext.modules?.()['group-chat']) {
    for(const [name,title] of [['group-chat','群聊讨论'],['review-panel','审查团审查']]){
      const defaults={kind:'atomic',name,host:name==='review-panel'?'requirements-reviewer':'facilitator',minSpeakers:name==='review-panel'?2:1};
      result.push({type:'module',name,title,version:1,defaults,...discussionPorts(defaults)});
    }
  }
  return result;
}
