import { randomUUID } from 'node:crypto';
import { WorkflowHost, canRetryModelRequest, canRetryInterruptedModelRequest, missingModelResult, type RunSnapshot } from '../workflow/host.ts';
import { CompletionError, type Complete } from '../workflow/model.ts';
import type { Graph, Json, ToolName } from '../workflow/graph.ts';
import { readSpec, refOf, digest, publish, type Records } from '../infrastructure/storage.ts';
import { instanceFile, loadVersion, type Version } from '../infrastructure/node-files.ts';
import { defaults, validate } from '../runs/diagram.ts';
import { requireWorktreeRoot, inspectBaseline, detachedBranch, prepareDetached, prepareEmpty, checkRoot, type GitBaseline } from '../infrastructure/worktree.ts';
import { executeToolRequest, type ToolObserver } from './tool-requests.ts';
import type { EffectDoneDetails, ExecutionModelStage, RunQuestion as Q, ToolScope, WorkflowContext } from '../runs/context.ts';
import { WorkspaceCatalog } from './workspace-catalog.ts';
import { analysis, canRecoverPlanReply, execution, executionResultFields } from '../runs/workflows.ts';
import { publicDiscussion } from '../runs/conversation.ts';
import type { AnalysisConversation } from '../../shared/conversation.ts';
import {validAnswer, type AnswerDraft, type ChoiceAnswer} from '../../shared/conversation.ts';
import { completeJson, InvalidJsonReply, readJsonReply } from '../runs/json-reply.ts';
import { appendLog, nodeAction, saveHost, statusTitle, type LogFields } from '../runs/log.ts';
import { Fault, Wait, Interrupted, insist, obj, str, message, analysisDefaultVersion, isCurrentAnalysis, type Diagram, type Run, type Agent } from '../runs/types.ts';
import {hostPrompts} from '../runs/agent-prompts.ts';
import {logError, type DiagnosticLog} from '../infrastructure/diagnostic-log.ts';
import type {RunLogDetails} from '../runs/log-types.ts';
import { modelOutputBudget } from '../config.ts';
import { object, ReplyFieldError, text, type ReplyParser } from '../runs/reply-contract.ts';
import type {MergeResults, TaskResults} from '../../shared/execution-results.ts';

const baselineEffect = 'git-baseline/write';
const emptyCommitQuestion = 'git-baseline/empty-commit';
const isCommitHash = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export class Service {
  private host: WorkflowHost;
  private readonly catalog: WorkspaceCatalog;
  private readonly toolLogs = new Map<string, ReadonlyMap<string, RunLogDetails>>();
  readonly loaded = new Set<string>();
  readonly driving = new Map<string, Promise<void>>();
  private again = new Set<string>();
  readonly signals = new Map<string, AbortController>();
  constructor(readonly db: Records, readonly complete: Complete, probeWorktree = requireWorktreeRoot, readonly diagnostics?: DiagnosticLog,
    readonly maxOutputTokens = modelOutputBudget()) {
    const model = completeJson(request => {
      const limit = request.modelOptions?.maxInputCharacters;
      const length = limit === undefined ? undefined : JSON.stringify(request.messages).length;
      if (limit !== undefined && length !== undefined && length > limit) {
        this.modelDiagnostic(request, 'input-budget', {limit, length});
        throw new Fault(422, '本步骤的需求与上下文超出长度预算，请精简需求后新建分析');
      }
      return complete(request);
    }, request => this.modelDiagnostic(request, 'json-format'));
    this.catalog = new WorkspaceCatalog(db, model, probeWorktree);
    this.host = new WorkflowHost({
      load: async id => db.get<RunSnapshot>('host', id),
      save: async s => {
        // The host supplies a detached snapshot: keep reasoning in-flight only.
        for (const task of s.tasks) for (const m of task.messages) if (m.role === 'assistant') delete m.reasoning_content;
        saveHost(db, s, this.toolLogs.get(s.id));
      }
    }, model);
  }
  recover() {
    for (const r of this.db.all<Run>('run')) if (r.status === 'running' || r.status === 'waiting') {
      if (r.kind === 'analysis' && !isCurrentAnalysis(r)) {
        this.change(r.id, run => { run.status = 'failed'; run.error = '旧版需求分析运行已停止，请新建运行'; });
      } else this.schedule(r.id);
    }
  }
  bind(path: string) {
    const workspace = this.catalog.bind(path);
    this.diagnostics?.write('INFO', '工作区已绑定', {workspaceId: workspace.workspaceId}, workspace.path);
    return workspace;
  }
  root(id: string) { return this.catalog.root(id); }
  workspace(id: string) { return this.catalog.workspace(id); }
  importSpec(ws: string, raw: unknown) { return this.catalog.importSpec(ws, raw); }
  version(ws: string, id: string, spec?: unknown) { return this.catalog.version(ws, id, spec); }
  generate(ws: string, raw: unknown, signal: AbortSignal) { return this.catalog.generate(ws, raw, signal); }
  saveVersion(raw: unknown) { return this.catalog.saveVersion(raw, id => this.availableRun(id)); }

  runView(id: string) {
    const run = this.availableRun(id);
    const {graph, states, input, id: runId, gatewayRetries, reviewResults, ...view} = run;
    const interruptedRetries = this.interruptedModelRetries(run);
    return {
      runId,
      ...view,
      ...(interruptedRetries || this.gatewayRetries(run) || this.hasRecoverablePlan(run) ? {canResume: true} : {}),
      ...(interruptedRetries ? {resumeRequiresConfirmation: true} : {}),
      ...(run.kind === 'analysis' ? {conversation: this.analysisConversation(run)} : {})
    };
  }

  graphView(id: string) {
    const run = this.availableRun(id);
    const instances = this.db.prefix<{id: string; agentId: string}>('instance', run.id + '/');
    const rounds = this.db.get<Record<number, string[]>>('round-nodes', run.id);
    return {
      ...run.graph,
      instances,
      ...(run.kind === 'execution' ? {
        taskResults: this.taskResults(run, instances),
        mergeResults: this.mergeResults(run.id, rounds),
        reviewResults: run.reviewResults ?? {}
      } : {}),
      graphVersion: run.graphVersion,
      positions: this.db.get('layout', run.id),
      rounds,
      revision: run.revision,
      nodes: run.graph.nodes.map(n => ({...n, state: run.states[n.id] ?? 'pending'}))
    };
  }
  private taskResults(run: Run, instances: {id: string; agentId: string}[]): TaskResults {
    const executorIds = new Set(run.graph.nodes.filter(n => n.kind === 'executor').map(n => n.agentId));
    const results: TaskResults = {};
    for (const {id, agentId} of instances) {
      if (!executorIds.has(agentId) || !id.startsWith(run.id + '/')) continue;
      const step = id.slice(run.id.length + 1);
      const match = /^exec\/([1-9]\d*)\/([^/]+)$/.exec(step);
      if (!match || match[2] !== agentId) continue;
      const commit = this.db.get<unknown>('value', `${id}/commit`);
      if (!isCommitHash(commit)) continue;
      try {
        const raw = this.db.get<unknown>('value', `${run.id}/reply/${step}`);
        const result = {commit, ...executionResultFields(object(raw, '$'))};
        (results[Number(match[1])] ??= Object.create(null))[agentId] = result;
      } catch (error) {
        if (!(error instanceof ReplyFieldError)) throw error;
        // Old or incomplete checkpoints are not confirmed task results.
      }
    }
    return results;
  }
  private mergeResults(runId: string, rounds?: Record<number, string[]>): MergeResults {
    const results: MergeResults = {};
    for (const round of Object.keys(rounds ?? {}).map(Number)) {
      const step = `exec/${round}`;
      const commit = this.db.get<unknown>('value', `${runId}/${step}/merged`);
      if (!isCommitHash(commit)) continue;
      try {
        const raw = object(this.db.get<unknown>('value', `${runId}/reply/${step}/summary`), '$');
        results[round] = {commit, summary: text(raw.summary, 'summary')};
      } catch (error) {
        if (!(error instanceof ReplyFieldError)) throw error;
      }
    }
    return results;
  }
  logs(id: string, after: unknown) {
    const run = this.run(id);
    insist(after === undefined || typeof after === 'string' && /^\d+$/.test(after) && Number.isSafeInteger(Number(after)), '日志游标无效', 400);
    return {...this.db.logs(id, Number(after ?? 0)), status: run.status};
  }
  run(id: string) {
    const r = this.db.get<Run>('run', id);
    insist(r, '未知运行', 404);
    return r;
  }
  private availableRun(id: string) {
    const run = this.run(id);
    insist(!run.deletedAt, '任务已删除', 404);
    return run;
  }
  modelDiagnostic(request: Pick<Parameters<Complete>[0], 'diagnosticContext' | 'modelOptions' | 'finalReplyOnly'>,
    category: string, detail?: Record<string, unknown>) {
    const context = request.diagnosticContext;
    this.diagnostics?.write('WARN', '模型请求未通过校验', {
      runId: typeof context?.runId === 'string' ? context.runId : undefined,
      step: typeof context?.stepKey === 'string' ? context.stepKey : undefined
    }, {...context, category, finalReplyOnly: !!request.finalReplyOnly, maxTokens: request.modelOptions?.maxTokens, ...detail});
  }
  change(id: string, fn: (r: Run) => void, failure?: unknown) {
    const r = this.run(id),
      before = JSON.stringify(r);
    const {status, phase, round, handoff} = r;
    fn(r);
    if (JSON.stringify(r) !== before) {
      r.revision++;
      this.db.transaction(() => {
        this.db.put('run', id, r);
        if (phase !== r.phase || round !== r.round) {
          appendLog(this.db, r, `phase:${r.revision}`, {kind: 'phase', title: '进入新阶段'});
        }
        if (status !== r.status) {
          appendLog(this.db, r, `status:${r.revision}`, {kind: 'run', title: statusTitle[r.status],
            state: r.status === 'failed' || r.status === 'interrupted' ? 'failed' : undefined, detail: r.error},
          failure === undefined ? undefined : {error: logError(failure)});
        }
        if (r.handoff && JSON.stringify(handoff) !== JSON.stringify(r.handoff)) {
          appendLog(this.db, r, `handoff:${r.revision}`, {kind: 'run', title: r.handoff.status === 'started' ? '已交接到执行工作流' : '自动交接失败',
            state: r.handoff.status === 'failed' ? 'failed' : 'done', detail: r.handoff.error ?? r.handoff.runId});
        }
      });
    }
    return r;
  }
  start(raw: unknown, id: string = randomUUID()) {
    const b = obj(raw),
      workspaceId = str(b.workspaceId),
      root = this.root(workspaceId),
      kind = b.kind,
      input = obj(b.input);
    insist(kind === 'analysis' || kind === 'execution', '未知工作流');
    const def = kind === 'analysis' ? analysisDefaultVersion : 'execution-default-1',
      graphVersion = b.graphVersion === undefined ? def : str(b.graphVersion);
    const builtIn = graphVersion === def;
    const record = this.db.get<Version>('version', graphVersion);
    insist(builtIn || record?.kind === kind && record.ws === workspaceId, '图版本不存在', 404);
    const material = builtIn ? undefined : loadVersion(root, graphVersion, record!, validate);
    insist(b.graphRevision === undefined || material?.revision === b.graphRevision, '节点文件已改变，请重新读取本地节点后启动', 409);
    const graph = material?.diagram ?? defaults(kind);
    const r: Run = {
      id,
      workspaceId,
      kind,
      input: {},
      graphVersion,
      graph,
      status: 'running',
      revision: 0,
      phase: kind === 'analysis' ? 'clarifying' : 'planning',
      round: 1,
      states: {}
    };
    if (kind === 'analysis' && !builtIn) r.currentAnalysisFlow = true;
    let specText: string | undefined;
    if (kind === 'analysis') {
      insist(input.autoExecute === undefined || typeof input.autoExecute === 'boolean', 'autoExecute 必须是布尔值');
      r.input = {
        text: str(input.text),
        autoExecute: input.autoExecute === true
      };
    } else {
      r.specRef = refOf(input.specRef);
      r.input = {
        specRef: r.specRef
      };
      specText = readSpec(this.db, workspaceId, root, r.specRef);
      insist(!record?.specHash || digest(specText) === record.specHash, '该工作流不对应此规格，请重新生成', 409);
    }
    if (kind === 'execution' || r.input.autoExecute) {
      try {
        requireWorktreeRoot(root);
      } catch (e) {
        throw new Fault(409, '执行需要已初始化的 Git 工作树根目录：' + message(e));
      }
    }
    this.db.transaction(() => {
      this.db.put('run', id, r);
      appendLog(this.db, r, 'start', {kind: 'run', title: '启动运行'},
        {result: r.kind === 'analysis' ? r.input.text : r.specRef});
      this.db.put('template', id, graph);
      if (record?.checks) this.db.put('checks', id, record.checks);
      if (material) this.db.put('layout', id, material.positions);
      if (specText) this.db.put('text', id, specText);
    });
    this.schedule(id);
    return {
      runId: id,
      status: r.status,
      graphVersion
    };
  }
  handoff(id: string, raw: unknown = {}) {
    const r = this.availableRun(id);
    insist(r.kind === 'analysis' && r.phase === 'published' && r.specRef, '没有待交接的规格', 409);
    if (r.handoff?.status === 'started') return r.handoff;
    const {graphVersion, graphRevision} = obj(raw);
    insist(graphVersion === undefined && graphRevision === undefined ||
      typeof graphVersion === 'string' && !!graphVersion && typeof graphRevision === 'string' && !!graphRevision,
    '请同时提供图版本与修订');
    const child = id + '-exec';
    try {
      if (!this.db.get('run', child)) this.start({
        kind: 'execution',
        workspaceId: r.workspaceId,
        graphVersion,
        graphRevision,
        input: {
          specRef: r.specRef
        }
      }, child);
      this.change(id, r => {
        r.handoff = {
          status: 'started',
          runId: child
        };
      });
    } catch (e) {
      this.change(id, r => {
        r.handoff = {
          status: 'failed',
          error: message(e)
        };
      });
    }
    return this.run(id).handoff;
  }
  analysisConversation(run: Run): AnalysisConversation {
    const order = (bucket:string,prefix:string) => new Map(this.db.ordered(bucket,prefix).map(r => [r.id,r.order]));
    const asks = order('question',run.id+'/'), answers = order('answered',run.id+'/'), replies = order('value',run.id+'/reply/');
    const questions = this.db.prefix<Q>('question', run.id + '/', true).filter(q => q.kind === 'business').map(q => ({
      id: q.id,
      agentId: q.agentId,
      question: q.question,
      items: q.items, order: asks.get(q.id), answerOrder: answers.get(q.id),
      answer: typeof q.answer === 'string' ? q.answer : undefined
    }));
    const discussion = publicDiscussion(this.db, run).map(e => ({...e, order: replies.get(run.id+'/reply/'+e.id)}));
    const draft = isCurrentAnalysis(run) && !run.specRef
      && this.db.get<{passed?: boolean}>('value', `${run.id}/reply/verdict/${run.round}`)?.passed === false
      ? this.db.get<{markdown?: string}>('value', `${run.id}/reply/draft/${run.round}`)?.markdown
      : undefined;
    return {request: run.input.text, questions, discussion, draft};
  }
  history() {
    const groups = new Map<string,{workspaceId:string;path:string;runs:{id:string;text:string}[]}>();
    for (const {id} of this.db.ordered('run').reverse()) {
      const r = this.run(id); if (r.kind !== 'analysis' || r.deletedAt) continue;
      const path = this.db.get<{root:string}>('workspace',r.workspaceId)?.root; if (!path) continue;
      const group = groups.get(r.workspaceId) ?? {workspaceId:r.workspaceId,path,runs:[]};
      group.runs.push({id,text:r.input.text ?? ''}); groups.set(r.workspaceId,group);
    }
    return [...groups.values()];
  }

  publishedSpec(id: string) {
    const run = this.availableRun(id);
    insist(run.kind === 'analysis' && run.phase === 'published' && run.specRef, '没有已发布的设计规格', 404);
    // Once handed off, show exactly what the executor received, even if the project moved.
    if (run.handoff?.status === 'started' && run.handoff.runId) {
      const child = this.availableRun(run.handoff.runId);
      const {specId, version} = run.specRef;
      insist(child.kind === 'execution' && child.workspaceId === run.workspaceId &&
        child.specRef?.specId === specId && child.specRef.version === version, '交接规格不一致', 409);
      const markdown = this.db.get<string>('text', child.id);
      if (markdown !== undefined) {
        insist(digest(markdown) === this.db.get<string>('spec', `${run.workspaceId}:${specId}:${version}`), '执行规格与发布版本不一致', 409);
        return {markdown};
      }
    }
    return {markdown: readSpec(this.db, run.workspaceId, this.root(run.workspaceId), run.specRef)};
  }
  tasks() {
    const runs = this.db.ordered('run').reverse().map(({id}) => this.run(id));
    const byId = new Map(runs.map(run => [run.id, run]));
    const children = new Set(runs.flatMap(run => run.handoff?.runId ? [run.handoff.runId] : []));
    return runs.flatMap(run => {
      if (run.deletedAt || children.has(run.id)) return [];
      const workspacePath = this.db.get<{root: string}>('workspace', run.workspaceId)?.root;
      if (!workspacePath) return [];
      const visible = (run.handoff?.runId && byId.get(run.handoff.runId)) || run;
      const spec = run.specRef;
      const title = (run.kind === 'analysis' ? run.input.text?.trim() :
        this.db.get<string>('text', run.id)?.split(/\r?\n/).find(line => line.trim())?.replace(/^\s*#+\s*/, '').trim()) ||
        (spec ? `规格 ${spec.specId} · V${spec.version}` : '未命名任务');
      return [{runId: run.id, kind: run.kind, workspaceId: run.workspaceId, workspacePath, title,
        status: visible.status, phase: visible.phase,
        done: visible.kind === 'execution' && visible.status === 'completed' && visible.phase === 'delivered'}];
    });
  }
  deleteTask(id: string) {
    const run = this.run(id);
    if (run.deletedAt) return;
    insist(!this.db.all<Run>('run').some(parent => parent.handoff?.runId === id), '请从任务列表删除此任务', 409);
    const childId = run.handoff?.runId;
    const child = childId ? this.db.get<Run>('run', childId) : undefined;
    const runs = child ? [run, child] : [run];
    const deletedAt = new Date().toISOString();
    const active = runs.filter(run => run.status === 'running' || run.status === 'waiting');
    this.db.transaction(() => {
      for (const run of runs) {
        if (run.status === 'running' || run.status === 'waiting') run.status = 'cancelled';
        run.deletedAt = deletedAt;
        run.revision++;
        this.db.put('run', run.id, run);
        appendLog(this.db, run, `deleted:${run.revision}`, {kind: 'run', title: '删除任务'});
      }
    });
    for (const run of active) this.stopRun(run.id);
  }
  draft(id:string,qid:string,raw:unknown) {
    const q=this.db.get<Q>('question',qid), d=obj(raw);
    insist(q?.runId===id && q.items && q.answer===undefined && ['running','waiting'].includes(this.run(id).status),'问题已关闭',409);
    const {answers,index}=d, items=q.items;
    insist(Array.isArray(answers) && answers.length===items.length && answers.every((a,i)=>a===null || validAnswer(items[i],a,true)) && typeof index==='number' && Number.isInteger(index) && index>=0 && index<items.length && answers.slice(0,index).every((a,i)=>validAnswer(items[i],a)), '无效答题草稿');
    this.db.put('question',qid,{...q,draft:{index,answers}});
  }
  publicAnswers(id: string) {
    return this.db.prefix<Q>('question', id + '/').filter(q => q.kind === 'business' && !q.purpose && q.answer !== undefined).map(q => ({
      question: q.question,
      answer: q.answer
    }));
  }
  questions(id: string) {
    const r = this.availableRun(id);
    return ['running', 'waiting'].includes(r.status) ? this.db.prefix<Q>('question', id + '/').filter(q => q.answer === undefined) : [];
  }
  answer(id: string, qid: string, v: unknown) {
    const q = this.db.get<Q>('question', qid);
    insist(q?.runId === id, '未知问题', 404);
    insist(['running', 'waiting'].includes(this.run(id).status) && q.answer === undefined, '问题已关闭', 409);
    this.root(this.run(id).workspaceId);
    let responses: ChoiceAnswer[] | undefined;
    if (q.items) {
      const items = q.items;
      insist(Array.isArray(v) && v.length === items.length && v.every((a, i) => validAnswer(items[i], a)), '请完整回答每道题');
      responses = v;
      v = v.map((a, i) => `${items[i].question}：${'option' in a ? items[i].options[a.option] : a.custom.trim()}`).join('\n');
    }
    let answer: string | {allow: boolean};
    if (q.kind === 'business') {
      answer = str(v);
      if (qid === `${id}/${emptyCommitQuestion}`) {
        answer = answer.trim();
        insist(answer === '同意' || answer === '拒绝', '请输入「同意」或「拒绝」');
      }
    } else {
      const {allow} = obj(v);
      insist(typeof allow === 'boolean', '需要布尔值 allow');
      answer = {allow};
    }
    const run = this.run(id);
    this.db.transaction(() => {
      this.db.put('answered', qid, true);
      this.db.put('question', qid, {...q, draft: undefined, responses, answer});
      appendLog(this.db, run, 'answer:' + qid, questionLog(run, q, answer));
    });
    this.change(id, r => {
      r.status = 'running';
    });
    this.schedule(id);
  }
  cancel(id: string) {
    const r = this.run(id);
    if (!['running', 'waiting'].includes(r.status)) return;
    this.change(id, r => {
      r.status = 'cancelled';
    });
    this.stopRun(id);
  }
  private stopRun(id: string) {
    this.signals.get(id)?.abort();
    for (const child of this.loaded) if (child.startsWith(id + '/')) void this.host.cancel(child);
  }
  async resume(id:string) {
    const r = this.availableRun(id);
    this.root(r.workspaceId);
    insist(r.kind !== 'analysis' || isCurrentAnalysis(r),
      '旧版需求分析运行不支持续跑，请新建运行', 409);
    await this.driving.get(id);
    const current = this.availableRun(id);
    insist(current.revision === r.revision, '运行状态已改变', 409);
    const retries = this.interruptedModelRetries(current) ?? this.gatewayRetries(current);
    insist(retries || this.hasRecoverablePlan(current) || current.kind === 'analysis' && current.status === 'cancelled', '该运行当前无法续跑', 409);
    this.signals.delete(id);
    this.change(id, run => {
      run.status = 'running';
      delete run.error;
      if (retries) run.gatewayRetries = retries;
      else delete run.gatewayRetries;
    });
    this.schedule(id);
  }
  private gatewayRetries(run: Run) {
    if (run.kind !== 'execution' || run.status !== 'failed' ||
        !run.error?.includes('HTTP 524') && !/^DeepSeek HTTP 400(?:：|$)/.test(run.error ?? '')) return undefined;
    const failures = this.db.prefix<RunSnapshot>('host', run.id + '/').filter(canRetryModelRequest);
    return failures.length ? Object.fromEntries(failures.map(checkpoint => [checkpoint.id, checkpoint.revision])) : undefined;
  }
  private interruptedModelRetries(run: Run) {
    if (run.kind !== 'execution' || run.status !== 'interrupted' || run.error !== missingModelResult) return undefined;
    const prefix = `${run.id}/exec/${run.round}/`;
    const checkpoints = this.db.prefix<RunSnapshot>('host', prefix).filter(checkpoint =>
      checkpoint.id.startsWith(prefix) && canRetryInterruptedModelRequest(checkpoint));
    return checkpoints.length ? Object.fromEntries(checkpoints.map(checkpoint => [checkpoint.id, checkpoint.revision])) : undefined;
  }
  private hasRecoverablePlan(run: Run) {
    if (run.kind !== 'execution' || run.status !== 'failed' || run.phase !== 'repairing' || run.error !== '需要非空文本') return false;
    return canRecoverPlanReply(this.db.get('value', `${run.id}/reply/exec/${run.round}/plan`));
  }
  canResumeExecution(run: Run) {
    return !!(this.interruptedModelRetries(run) || this.gatewayRetries(run) || this.hasRecoverablePlan(run));
  }
  // Re-enter from durable step results. Only unfinished invocations and effects run.
  schedule(id: string) {
    if (this.driving.has(id)) {
      this.again.add(id);
      return;
    }
    const p = Promise.resolve().then(async () => {
      try {
        // Check the journal before opening the workspace. Its current state is
        // not evidence that an unconfirmed write completed successfully.
        if (this.run(id).kind === 'execution' && !this.db.get('baseline', id) &&
            this.db.get('intent', `${id}/${baselineEffect}`) && !this.db.get('value', `${id}/${baselineEffect}`)) {
          throw new Interrupted('Git 基线准备结果不明，请核对仓库；不会自动重放');
        }
        const ctx = new Context(this, id);
        ctx.active();
        if (ctx.r.kind === 'analysis') await analysis(ctx);
        else {
          await ctx.prepareExecutionBaseline();
          ctx.active();
          await execution(ctx);
        }
        ctx.active();
        this.change(id, r => {
          r.status = 'completed';
        });
      } catch (e) {
        if (this.run(id).status === 'cancelled') return;
        this.change(id, r => {
          if (e instanceof Wait) r.status = 'waiting';
          else {
            r.status = e instanceof Interrupted ? 'interrupted' : 'failed';
            r.error = message(e);
          }
        }, e instanceof Wait ? undefined : e);
      }
    }).finally(() => {
      this.driving.delete(id);
      if (this.again.delete(id) && ['running', 'waiting'].includes(this.run(id).status)) this.schedule(id);
    });
    this.driving.set(id, p);
  }
  async invoke(ctx: Context, key: string, a: Agent, contract: string, input: unknown, scope?: ToolScope, stage?: ExecutionModelStage, textKey?: 'text' | 'summary') {
    const id = ctx.key(key);
    const isAnalysis = ctx.r.kind === 'analysis';
    const canAsk = isAnalysis ? key.startsWith('clarify/') : true;
    const tools: ToolName[] = scope?.conflicts ? ['list_files', 'read_file', 'write_file']
      : scope ? ['read_file', 'list_files', 'shell', ...(scope.write ? ['write_file' as const, 'fetch_dependency' as const] : [])]
      : canAsk ? ['ask_user'] : [];
    const shellContext = tools.includes('shell')
      ? hostPrompts.shell(process.platform === 'win32')
      : '';
    const askContext = ctx.r.kind === 'analysis' && tools.includes('ask_user')
      ? hostPrompts.clarifyTool
      : '';
    const node = ctx.r.graph.nodes.find(n => n.agentId === a.id);
    const isDiscussion = isAnalysis && (node?.kind === 'participant' || node?.kind === 'review_participant');
    const concise = !textKey && !isDiscussion && stage !== 'plan' && (isAnalysis || stage) ? hostPrompts.concise : '';
    const taskPrompt = `${hostPrompts.role(a, contract)}${concise}${shellContext}${askContext}`;
    const graph: Graph = {
      version: 'invocation-1',
      entry: 'agent',
      nodes: {
        agent: {
          kind: 'agent',
          jsonObject: textKey ? false : undefined,
          requireChoices:ctx.r.kind==='analysis',
          tools,
          modelOptions: {maxTokens: this.maxOutputTokens, ...(isAnalysis ? {thinking: false, maxInputCharacters: 64_000} : {})},
          diagnosticContext: {correlationId: `${ctx.id}:${key}`, runId: ctx.id, runKind: ctx.r.kind, graphVersion: ctx.r.graphVersion,
            phase: ctx.r.phase, round: ctx.r.round, stepKey: key, agentId: a.id, agentRole: a.role},
          prompt: textKey ? `${hostPrompts.textPrefix}${taskPrompt}` : isAnalysis
            ? `${hostPrompts.analysisPrefix}${taskPrompt}`
            : `${taskPrompt}${hostPrompts.executionSuffix}`,
          accept: () => true,
          read: text => ({
            outcome: 'done',
            value: textKey ? {[textKey]: str(text).trim()} : readJsonReply(text)
          }),
          routes: {
            done: {
              kind: 'end'
            }
          }
        }
      }
    };
    if (!this.loaded.has(id)) {
      const path = ctx.r.kind === 'execution' && a.id !== 'planner'
        ? instanceFile(ctx.root, ctx.id, key, node!, a) : undefined;
      this.db.put('instance', id, {
        id,
        runId: ctx.id,
        agentId: a.id,
        role: a.role,
        prompt: a.prompt,
        task: a.task,
        path
      });
      if (this.db.get('host', id)) await this.host.restore(graph, id);
      else await this.host.start(graph, JSON.parse(JSON.stringify(input)), id);
      this.loaded.add(id);
    }
    if (ctx.r.kind==='analysis' && this.host.get(id).status==='cancelled') await this.host.resumeCancelled(id);
    const retryRevision = ctx.r.gatewayRetries?.[id];
    if (retryRevision !== undefined) {
      const retried = await this.host.retryModelRequest(id, retryRevision);
      if (retried) ctx.log(`node:retry:${key}:${retryRevision}`, {
        kind: 'node', state: 'started', step: key, agentId: a.id, role: a.role, task: a.task, title: '重试失败的模型请求'
      });
      ctx.update(run => { delete run.gatewayRetries?.[id]; });
    }
    for (;;) {
      ctx.active();
      const s = await this.host.advance(id);
      ctx.active();
      if (s.status === 'completed') return obj(s.result!.value);
      if (s.status === 'interrupted') throw new Interrupted(canRetryInterruptedModelRequest(s) ? missingModelResult : s.error);
      if (s.status === 'failed') throw new Fault(422, s.error ?? '模型调用未完成', {cause: this.host.takeFailure(id)});
      insist(s.status === 'waiting', s.error ?? '模型调用未完成');
      let blocked = false;
      for (const q of this.host.questions(id)) {
        try {
          const answer = ctx.ask(key + '/' + q.id, {
            kind: 'business',
            question: q.question,
            items: q.items,
            agentId: a.id,
            callId: q.toolCallId
          });
          await this.host.answer(id, q.id, answer);
        } catch (e) {
          if (!(e instanceof Wait)) throw e;
          blocked = true;
          if (ctx.r.kind === 'analysis') break;
        }
      }
      for (const q of this.host.externalRequests(id)) {
        const diagnostic: RunLogDetails = {};
        const tool = q.call.function.name;
        const log = this.diagnostics;
        const observer: ToolObserver | undefined = log && {
          async execute(fn) {
            const started = performance.now();
            log.write('DEBUG', `开始执行工具 ${tool}`, {runId: ctx.id, step: key, callId: q.call.id});
            try { return await fn(); }
            finally { diagnostic.durationMs = performance.now() - started; }
          },
          shellOutput(output) { diagnostic.shell = output; }
        };
        let result: Json;
        try {
          result = await executeToolRequest(ctx, key, a.id, q, scope, observer);
        } catch (e) {
          if (e instanceof Wait) {
            blocked = true;
            continue;
          }
          if (e instanceof Interrupted) throw e;
          if (log) diagnostic.error = logError(e);
          result = {
            ok: false,
            error: message(e)
          };
        }
        ctx.active();
        if (log) this.toolLogs.set(id, new Map([[q.id, diagnostic]]));
        try { await this.host.answer(id, q.id, result); }
        finally { this.toolLogs.delete(id); }
      }
      if (blocked) throw new Wait();
    }
  }
}

export class Context implements WorkflowContext {
  readonly root: string;
  readonly template: Diagram;
  readonly signal: AbortSignal;
  constructor(readonly svc: Service, readonly id: string) {
    this.root = svc.root(this.r.workspaceId);
    this.template = svc.db.get<Diagram>('template', id)!;
    if (!svc.signals.has(id)) svc.signals.set(id, new AbortController());
    this.signal = svc.signals.get(id)!.signal;
  }
  get r() {
    return this.svc.run(this.id);
  }
  publicAnswers() { return this.svc.publicAnswers(this.id); }
  publishSpec(draft: string) { return publish(this.svc.db, this.r.workspaceId, this.root, draft, this.id); }
  handoff() { this.svc.handoff(this.id); }
  executionSpec() { return this.svc.db.get<string>('text', this.id)!; }
  executionBaseline() {
    const base = this.svc.db.get<GitBaseline>('baseline', this.id);
    insist(base, '执行基线尚未准备');
    return base;
  }
  async prepareExecutionBaseline() {
    const db = this.svc.db;
    const saved = db.get<GitBaseline>('baseline', this.id);
    if (saved) return;
    let base = this.value<GitBaseline>(baselineEffect);
    if (!base) {
      const requestedBranch = this.value<string>(emptyCommitQuestion);
      const state = requestedBranch === undefined ? inspectBaseline(this.root) : undefined;
      if (!state || state.kind === 'empty') {
        const branch = state ? this.keep(emptyCommitQuestion, state.branch) : requestedBranch;
        const answer = this.ask(emptyCommitQuestion, {kind: 'business',
          question: '仓库尚无提交。允许后端在当前分支创建首次空提交吗？请输入「同意」或「拒绝」。'});
        insist(answer === '同意', '已拒绝创建首次空提交，执行准备已结束', 409);
        const current = inspectBaseline(this.root);
        if (current.kind === 'ready') base = current.base;
        else if (current.kind === 'detached') {
          const newBranch = detachedBranch(this.root, this.id);
          base = await this.writeBaseline(() => prepareDetached(this.root, newBranch, current.head));
        } else {
          insist(current.branch === branch, '仓库状态已改变，请重新启动执行', 409);
          base = await this.writeBaseline(() => prepareEmpty(this.root, current.branch));
        }
      } else if (state.kind === 'detached') {
        const branch = detachedBranch(this.root, this.id);
        base = await this.writeBaseline(() => prepareDetached(this.root, branch, state.head));
      } else {
        base = state.base;
      }
    }
    try { checkRoot(this.root, base.branch, base.head); }
    catch (e) {
      if (this.value<GitBaseline>(baselineEffect)) throw new Interrupted('已确认的 Git 写入结果与当前工作区不一致：' + message(e));
      throw e;
    }
    db.put('baseline', this.id, base);
  }
  private writeBaseline(write: () => GitBaseline) {
    return this.effect(baselineEffect, () => {
      this.active();
      try { return write(); }
      catch (e) { throw new Interrupted('无法确认 Git 基线准备结果，请核对仓库：' + message(e)); }
    });
  }
  preparedChecks() { return this.svc.db.get<string[]>('checks', this.id); }
  recordRoundTasks(round: number, tasks: string[]) {
    const rounds = this.svc.db.get<Record<number, string[]>>('round-nodes', this.id) ?? {};
    this.svc.db.put('round-nodes', this.id, {...rounds, [round]: tasks});
  }
  recordDelivery(key: string, commit: string) {
    const path = instanceFile(this.root, this.id, key, {id: 'deliver', kind: 'deliver'}, undefined, `受审提交：${commit}`);
    const id = this.key(key);
    this.svc.db.put('instance', id, {id, agentId: 'deliver', role: '交付', task: commit, path});
  }
  key(k: string) {
    return this.id + '/' + k;
  }
  log(key: string, fields: LogFields, details?: RunLogDetails) {
    appendLog(this.svc.db, this.r, key, fields, details);
  }
  active() {
    this.signal.throwIfAborted();
    insist(['running', 'waiting'].includes(this.r.status), '运行已结束', 409);
  }
  update(fn: (r: Run) => void) {
    this.active();
    this.svc.change(this.id, fn);
  }
  stage(k: string, phase: string, round: number) {
    if (!this.svc.db.get('stage', this.key(k))) {
      this.update(r => {
        r.phase = phase;
        r.round = round;
      });
      this.svc.db.put('stage', this.key(k), true);
    }
  }
  value<T>(key: string) {
    return this.svc.db.get<T>('value', this.key(key));
  }
  keep<T>(key: string, v: T) {
    this.svc.db.put('value', this.key(key), v);
    return v;
  }
  async effect<T>(key: string, fn: () => T | Promise<T>, doneDetails?: EffectDoneDetails<T>): Promise<T> {
    this.active();
    const v = this.value<T>(key);
    if (v !== undefined) return v;
    const k = this.key(key);
    if (!this.svc.db.claim('intent', k, true)) throw new Interrupted('外部操作结果不明，不自动重放：' + key);
    const toolEffect = /\/(shell|download|file)$/.test(key);
    if (!toolEffect) this.log('effect:start:' + key, {kind: 'effect', state: 'started', title: '开始工作区操作', step: key});
    let result: T;
    try {
      result = await fn();
    } catch (e) {
      if (!toolEffect && !this.signal.aborted) this.log('effect:failed:' + key, {
        kind: 'effect', state: 'failed', title: '工作区操作失败', step: key, detail: message(e)
      });
      throw e;
    }
    try {
      this.keep(key, result);
    } catch {
      throw new Interrupted('已启动的操作无法保存结果：' + key);
    }
    if (!toolEffect) this.log('effect:done:' + key, {kind: 'effect', state: 'done', title: '完成工作区操作', step: key}, doneDetails?.(result));
    return result;
  }
  pending(key: string) {
    return this.svc.db.get<Q>('question', this.key(key));
  }
  ask(key: string, q: Omit<Q, 'id' | 'runId' | 'answer'>): Json {
    this.active();
    const id = this.key(key),
      old = this.svc.db.get<Q>('question', id);
    if (old?.answer !== undefined) return old.answer;
    if (!old) {
      const question = {...q, id, runId: this.id};
      const run = this.r;
      this.svc.db.transaction(() => {
        this.svc.db.put('question', id, question);
        this.svc.db.put('run', this.id, {...run, revision: run.revision + 1});
        appendLog(this.svc.db, run, 'question:' + id, questionLog(run, question));
      });
    }
    throw new Wait();
  }
  evidence(key: string, id: string, result: Json) {
    this.keep(key + '/evidence', {
      ...this.value<Record<string, Json>>(key + '/evidence'),
      [id]: result
    });
  }
  async model<T>(key: string, id: string, contract: string, input: unknown, scope: ToolScope | undefined,
    stage: ExecutionModelStage | undefined, parse: ReplyParser<T>, textKey?: 'text' | 'summary') {
    const cached = this.value<unknown>('reply/' + key);
    const decode = (value: unknown) => {
      try { return parse(object(value, '$')); }
      catch (error) {
        if (!(error instanceof ReplyFieldError)) this.svc.modelDiagnostic({diagnosticContext: {runId: this.id,
          runKind: this.r.kind, graphVersion: this.r.graphVersion, phase: this.r.phase, round: this.r.round, stepKey: key, agentId: id},
        modelOptions: {maxTokens: this.svc.maxOutputTokens}}, 'runtime');
        throw error;
      }
    };
    let cacheError: ReplyFieldError | undefined;
    if (cached !== undefined) {
      try { return decode(cached); }
      catch (error) {
        if (!(error instanceof ReplyFieldError)) throw error;
        cacheError = error;
      }
    }
    this.update(r => {
      r.states[id] = 'active';
    });
    const a = this.r.graph.agents.find(a => a.id === id);
    insist(a, '未知 Agent');
    const metadata = input as {topic?: unknown; round?: unknown} | null;
    const data = {kind: 'node' as const, agentId: id, role: a.role, task: a.task, step: key,
      title: nodeAction(this.r, key, id), topic: typeof metadata?.topic === 'string' ? metadata.topic : undefined,
      discussionRound: typeof metadata?.topic === 'string' && typeof metadata.round === 'number' ? metadata.round : undefined};
    this.log('node:start:' + key, {...data, state: 'started'});
    try {
      let raw = cached === undefined ? await this.svc.invoke(this, key, a, contract, input, scope, stage, textKey) : cached;
      let result: T;
      let repairKey: string | undefined;
      try {
        if (cacheError) throw cacheError;
        result = decode(raw);
      }
      catch (error) {
        if (!(error instanceof ReplyFieldError) || textKey) throw error;
        const purpose = error.agendaOverflow ? 'agenda-regenerate' : 'reply-field-repair';
        repairKey = `repair/${key}`;
        const previous = this.value<{status: 'failed' | 'done'; message?: string}>(repairKey);
        if (previous) throw new Fault(422, previous.message ?? `${key}：修复检查点无效`);
        const run = this.r;
        const diagnosticContext = {runId: this.id, runKind: run.kind, graphVersion: run.graphVersion,
          phase: run.phase, round: run.round, stepKey: key, agentId: id, agentRole: a.role, purpose};
        const report = (failure: ReplyFieldError) => this.svc.diagnostics?.write('WARN', '模型回复字段契约错误',
          {runId: this.id, step: key}, {...diagnosticContext, category: 'field-contract', path: failure.path, constraint: failure.constraint,
            actualType: failure.actual === null ? 'null' : Array.isArray(failure.actual) ? 'array' : typeof failure.actual,
            actualLength: typeof failure.actual === 'string' || Array.isArray(failure.actual) ? failure.actual.length : undefined,
            maxTokens: this.svc.maxOutputTokens});
        report(error);
        const host = this.svc.db.get<RunSnapshot>('host', this.key(key));
        const facts = host?.toolResults.map(item => ({tool: item.call.function.name,
          arguments: item.call.function.arguments,
          result: 'result' in item ? item.result : host.questions.find(question => question.id === item.questionId)?.answer})) ?? [];
        // A missing real test cannot be fixed by rewording a model reply.
        const evidence = this.value<Record<string, Json>>(key + '/evidence');
        const testResults = Object.values(evidence ?? {});
        const required = (input as {requiredTestCommands?: string[]} | null)?.requiredTestCommands ?? [];
        const alternate = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).noTestsReason : undefined;
        if (stage === 'inspection' && (required.some(command => !testResults.some(item =>
          obj(item).command === command && obj(item).ok === true)) ||
          testResults.some(item => obj(item).ok !== true) ||
          !testResults.length && (this.value(key + '/test-requested') || typeof alternate !== 'string' || !alternate.trim()))) {
          throw new Fault(422, `${key}：实际测试证据不足，不能修复字段`);
        }
        const messages: Parameters<Complete>[0]['messages'] = [
          {role: 'system', content: hostPrompts.repair(a.role, contract, error.agendaOverflow)},
          {role: 'user', content: JSON.stringify({input, candidate: raw, facts, evidence, error: {path: error.path, constraint: error.constraint}})}
        ];
        const scoped = run.kind === 'analysis';
        this.active();
        const request = {messages, signal: this.signal, tools: [], jsonObject: true, finalReplyOnly: true, noTransportRetry: true,
          diagnosticContext, modelOptions: {maxTokens: this.svc.maxOutputTokens, ...(scoped ? {thinking: false, maxInputCharacters: 64_000} : {})}};
        const length = scoped ? JSON.stringify(messages).length : undefined;
        if (length !== undefined && length > 64_000) {
          this.svc.modelDiagnostic(request, 'input-budget', {limit: 64_000, length});
          throw new Fault(422, `${key}：修复上下文超出长度预算`);
        }
        const unknownLegacyRepair = this.value(key + '/no-change-reason') === undefined &&
          this.svc.db.get('intent', this.key(key + '/no-change-reason'));
        if (unknownLegacyRepair || !this.svc.db.claim('intent', this.key(repairKey), true)) {
          throw new Interrupted(`${key}：回复修复结果未知，不会重发`);
        }
        try {
          const repaired = await this.svc.complete(request);
          this.active();
          insist(repaired.kind === 'reply', '最终回复修复不得调用工具');
          raw = readJsonReply(repaired.message.content);
          result = decode(raw);
          const agendaPrefix = key.replace(/agenda$/, '');
          if (cached !== undefined && error.agendaOverflow && (
            this.svc.db.ordered('host', this.key(agendaPrefix)).some(snapshot => snapshot.id !== this.key(key)) ||
            this.svc.db.ordered('value', this.key('reply/' + agendaPrefix)).some(reply => reply.id !== this.key('reply/' + key)))) {
            // Existing conversations are indexed by topic order; a replacement cannot reuse their results under new topics.
            throw new ReplyFieldError('topics', '旧议程已有讨论记录，不能替换既有议题或重放讨论', null);
          }
        } catch (failure) {
          if (failure instanceof ReplyFieldError) report(failure);
          else this.svc.modelDiagnostic(request, failure instanceof InvalidJsonReply ? 'json-format' :
            this.signal.aborted ? 'cancelled' : failure instanceof CompletionError ? failure.kind : 'runtime');
          const detail = failure instanceof ReplyFieldError ? message(failure) : `${error.path}：最终回复修复未成功`;
          this.keep(repairKey, {status: 'failed', message: `${key}：${detail}`});
          throw new Fault(422, `${key}：${detail}`);
        }
      }
      this.svc.db.transaction(() => {
        const run = this.r;
        if (run.states[id] !== 'done') {
          run.states[id] = 'done';
          run.revision++;
          this.svc.db.put('run', this.id, run);
        }
        if (repairKey) this.keep(repairKey, {status: 'done'});
        this.keep('reply/' + key, raw);
        const discussion = run.kind === 'analysis' && /^(?:\d+\/(?:host|review_host)\/|verdict\/)/.test(key)
          ? publicDiscussion(this.svc.db, run, run.round).find(entry => entry.id === key)
          : undefined;
        appendLog(this.svc.db, run, 'node:done:' + key, {...data, state: 'done', discussion});
      });
      return result;
    } catch (e) {
      if (!(e instanceof Wait) && !this.signal.aborted) this.log('node:failed:' + key, {...data, state: 'failed', detail: message(e)});
      throw e;
    }
  }
}

function questionLog(run: Run, q: Q, answer?: Json): LogFields {
  const agent = run.graph.agents.find(a => a.id === q.agentId);
  const step = q.id.slice(run.id.length + 1, q.id.lastIndexOf('/'));
  const data = {agentId: q.agentId, role: agent?.role, task: agent?.task, questionId: q.id, callId: q.callId, step: step || undefined};
  if (q.kind === 'business') {
    return {...data, kind: 'question', state: answer === undefined ? 'waiting' : 'done',
      title: answer === undefined ? '等待用户答复' : '已收到用户答复', detail: typeof answer === 'string' ? answer : q.question};
  }
  const state = answer === undefined ? 'waiting' : obj(answer).allow ? 'approved' : 'denied';
  const name = q.command === undefined ? '依赖下载' : 'Shell';
  return {...data, kind: 'approval', state, tool: q.command === undefined ? 'fetch_dependency' : 'shell',
    title: `${name} ${{waiting: '等待审批', approved: '已批准', denied: '已拒绝'}[state]}`,
    command: q.command, cwd: q.cwd, reason: q.reason, detail: q.url};
}
