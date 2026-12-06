import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {localPath, digest} from './storage.ts';
import {Fault, insist, obj, str, type Agent, type Diagram, type Kind} from '../runs/types.ts';

export type Positions = Record<string, {x: number; y: number}>;
export type Version = {ws: string; kind: Kind; graph: Diagram; checks?: string[]; specHash?: string; materialized?: true};

function put(root: string, path: string, body: string) {
  const file = localPath(root, path, true);
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, body, {flag: 'wx', mode: 0o600});
  return path;
}

function nodeText(node: Diagram['nodes'][number], agent?: Agent) {
  const {task, ...metadata} = agent ?? (node.kind === 'publish' ? {role: node.label ?? '规格发布', task: node.detail ?? '独立审查通过后发布正式规格。'} : {role: node.label ?? '交付', task: node.detail ?? '仅在独立审查通过且工作区匹配受审提交后交付。'});
  return `---\n${JSON.stringify({...metadata, id: node.id, kind: node.kind})}\n---\n${task}\n`;
}

function checkedPositions(graph: Diagram, rawPositions: unknown) {
  const requested = rawPositions === undefined ? {} : obj(rawPositions);
  const positions: Positions = {};
  for (const node of graph.nodes) {
    if (requested[node.id] !== undefined) {
      const {x, y} = obj(requested[node.id]);
      insist(typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y), '节点坐标无效');
      positions[node.id] = {x, y};
    }
  }
  return positions;
}

export function versionFiles(root: string, id: string, graph: Diagram, rawPositions: unknown) {
  const prefix = `.weave/graphs/${id}`, positions = checkedPositions(graph, rawPositions);
  for (const node of graph.nodes.filter(n => n.kind !== 'planner')) put(root, `${prefix}/nodes/${node.id}.md`, nodeText(node, graph.agents.find(a => a.id === node.agentId)));
  put(root, `${prefix}/graph.json`, JSON.stringify({nodes: graph.nodes.filter(n => n.kind !== 'planner').map(({id, kind}) => ({id, kind, file: `nodes/${id}.md`})), edges: graph.edges.filter(e => e.from !== 'planner' && e.to !== 'planner'), positions}, null, 2));
}

export function loadVersion(root: string, id: string, record: Version, validate: (kind: Kind, graph: Diagram) => Diagram): {diagram: Diagram; positions: Positions; paths: Record<string, string>; revision?: string} {
  if (!record.materialized) return {diagram: record.graph, positions: {}, paths: {}, revision: undefined};
  const prefix = `.weave/graphs/${id}`;
  const layout = readFileSync(localPath(root, `${prefix}/graph.json`, true), 'utf8');
  let parsed: Record<string, unknown>;
  try { parsed = obj(JSON.parse(layout.replace(/^\uFEFF/, ''))); } catch { throw new Fault(422, `画布布局文件格式无效：${prefix}/graph.json`); }
  const positions = checkedPositions(record.graph, parsed.positions);
  const paths: Record<string, string> = {};
  const bodies: string[] = [];
  const controls = new Map<string, {label: string; detail: string}>();
  const agents = record.graph.nodes.flatMap(node => {
    const path = `${prefix}/nodes/${node.id}.md`;
    if (node.kind === 'planner') return record.graph.agents.filter(a => a.id === node.agentId);
    paths[node.id] = path;
    const text = readFileSync(localPath(root, path, true), 'utf8');
    bodies.push(text);
    const match = /^\uFEFF?---\r?\n([^\r\n]+)\r?\n---\r?\n([\s\S]*)$/.exec(text);
    insist(match, `节点文件格式无效：${path}`);
    let metadata: unknown;
    try { metadata = JSON.parse(match[1]); } catch { insist(false, `节点文件头部无效：${path}`); }
    const m = obj(metadata);
    insist(m.id === node.id && m.kind === node.kind, `不能修改节点标识和类型：${path}`);
    const task = match[2].replace(/\r?\n$/, '');
    if (!node.agentId) controls.set(node.id, {label: str(m.role), detail: task});
    return node.agentId ? [{id: node.agentId, role: str(m.role), prompt: str(m.prompt), task: str(task)}] : [];
  });
  return {diagram: validate(record.kind, {...record.graph, nodes: record.graph.nodes.map(n => ({...n, ...controls.get(n.id)})), agents}), positions, paths, revision: digest(JSON.stringify([layout, ...bodies]))};
}

export function instanceFile(root: string, runId: string, key: string, node: Diagram['nodes'][number], agent?: Agent, evidence?: string) {
  const path = `.weave/runs/${runId}/${key}.md`;
  const text = nodeText(node, agent) + (evidence ? `\n${evidence}\n` : '');
  try { put(root, path, text); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    insist(readFileSync(localPath(root, path, true), 'utf8') === text, `运行节点快照已被修改：${path}`, 409);
  }
  return path;
}
