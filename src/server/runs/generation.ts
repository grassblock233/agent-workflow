import {agent, defaults, validate} from './diagram.ts';
import {ident, insist, list, obj, texts} from './types.ts';

export function generatedGraph(raw: unknown) {
  const value = obj(raw);
  const checks = texts(value.checks);
  const tasks = list(value.tasks).map(item => {
    const a = agent(item);
    return {...a, id: `task_${a.id}`, deps: texts(obj(item).deps).map(dep => `task_${ident(dep)}`)};
  });
  insist(checks.length && tasks.length, '生成的工作流缺少任务或整体验收条件');
  const graph = defaults('execution');
  for (const {deps, ...a} of tasks) {
    graph.nodes.push({id: a.id, kind: 'executor', agentId: a.id});
    graph.agents.push(a);
    for (const from of deps.length ? deps : ['planner']) graph.edges.push({from, to: a.id});
    if (!tasks.some(task => task.deps.includes(a.id))) graph.edges.push({from: a.id, to: 'merge'});
  }
  return {graph: validate('execution', graph), checks};
}
