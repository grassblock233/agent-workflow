import {randomUUID} from 'node:crypto';
import {digest, publish, readSpec, refOf, type Records} from '../infrastructure/storage.ts';
import {requireWorktreeRoot} from '../infrastructure/worktree.ts';
import {bindableDirectory, checkDirectoryAccess, checkDirectoryIdentity, type WorkspaceIdentity} from '../infrastructure/workspace-identity.ts';
import {validate} from '../runs/diagram.ts';
import {generatedGraph} from '../runs/generation.ts';
import {readJsonReply} from '../runs/json-reply.ts';
import {loadVersion, versionFiles, type Version} from '../infrastructure/node-files.ts';
import {Fault, insist, message, obj, str, type Run} from '../runs/types.ts';
import type {Complete} from '../workflow/model.ts';

export class WorkspaceCatalog {
  constructor(private readonly db: Records, private readonly complete: Complete, private readonly probeWorktree = requireWorktreeRoot) {}

  private gitReady(root: string) {
    try { this.probeWorktree(root); return true; } catch { return false; }
  }

  bind(path: string) {
    const binding = bindableDirectory(str(path));
    const {root} = binding;
    const id = this.db.ordered('workspace').find(({id}) => {
      const w = this.db.get<WorkspaceIdentity>('workspace', id)!;
      return w.root === root && w.dev === binding.dev && w.ino === binding.ino;
    })?.id ?? randomUUID();
    this.db.put('workspace', id, binding);
    return {workspaceId: id, path: root, gitReady: this.gitReady(root)};
  }

  root(id: string) {
    const w = this.db.get<WorkspaceIdentity>('workspace', id);
    insist(w, '未绑定工作区', 404);
    return checkDirectoryIdentity(w);
  }

  workspace(id: string) {
    let path: string;
    try { path = this.root(id); checkDirectoryAccess(path); }
    catch { throw new Fault(409, '工作区不可访问或身份已改变'); }
    return {workspaceId: id, path, gitReady: this.gitReady(path)};
  }

  importSpec(ws: string, v: unknown) {
    const markdown = str(v).replace(/^\uFEFF/, '');
    insist(markdown.trim() && !markdown.includes('\0'), 'Markdown 为空或编码无效');
    return {specRef: publish(this.db, ws, this.root(ws), markdown)};
  }

  version(ws: string, id: string, spec?: unknown) {
    const record = this.db.get<Version>('version', id);
    insist(record?.ws === ws, '图版本不存在', 404);
    const root = this.root(ws);
    if (spec !== undefined) {
      const markdown = readSpec(this.db, ws, root, refOf(spec));
      insist(record.kind === 'execution' && record.specHash === digest(markdown), '该工作流不对应此规格，请重新生成', 409);
    }
    return {...loadVersion(root, id, record, validate), checks: record.checks};
  }

  private materialize(record: Version, positions?: unknown) {
    const id = randomUUID(), root = this.root(record.ws);
    versionFiles(root, id, record.graph, positions);
    const saved = {...record, materialized: true as const};
    const material = loadVersion(root, id, saved, validate);
    this.db.put('version', id, saved);
    return {graphVersion: id, ...material, checks: saved.checks};
  }

  async generate(ws: string, raw: unknown, signal: AbortSignal) {
    const ref = refOf(raw);
    const spec = readSpec(this.db, ws, this.root(ws), ref);
    try {
      const result = await this.complete({signal, tools: [], finalReplyOnly: true, messages: [
        {role: 'system', content: '按正式设计规格生成可执行工作流。仅返回 JSON 对象 {checks:["可验证的整体验收条件"],tasks:[{id,role,prompt,task,deps:["其他任务 id"]}]}。任务描述需含预期产出；id 以英文字母开头且最多 60 字符；依赖不得成环。代码汇总、独立审查、失败返工和交付由服务添加，不要在 tasks 里重复这些关口。不要调用工具。'},
        {role: 'user', content: JSON.stringify({spec})}
      ]});
      signal.throwIfAborted();
      insist(result.kind === 'reply', '编排未返回工作流');
      const {graph, checks} = generatedGraph(readJsonReply(result.message.content));
      return this.materialize({ws, kind: 'execution', graph, checks, specHash: digest(spec)});
    } catch (error) {
      if (error instanceof Fault || (error as NodeJS.ErrnoException).code) throw error;
      throw new Fault(422, '无法生成工作流：' + message(error));
    }
  }

  saveVersion(raw: unknown, run: (id: string) => Run) {
    const b = obj(raw);
    if (b.sourceVersion !== undefined) {
      const ws = str(b.workspaceId), id = str(b.sourceVersion);
      const record = this.db.get<Version>('version', id);
      const loaded = this.version(ws, id);
      insist(loaded.revision === b.sourceRevision, '节点文件已改变，请重新读取后再保存', 409);
      return this.materialize({...record!, graph: validate(record!.kind, b)}, b.positions);
    }
    const r = run(str(b.sourceRunId));
    insist(r.revision === b.sourceRevision, '运行修订已改变', 409);
    const specText = this.db.get<string>('text', r.id);
    return this.materialize({ws: r.workspaceId, kind: r.kind, graph: validate(r.kind, b),
      checks: this.db.get<string[]>('checks', r.id), specHash: specText ? digest(specText) : this.db.get<Version>('version', r.graphVersion)?.specHash}, b.positions);
  }
}
