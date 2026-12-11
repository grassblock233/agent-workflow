import type { WorkflowContext as Context } from './context.ts';
import { validate } from './diagram.ts';
import { checkRoot, clean, commitWork, fastForward, git, head, integrate, tree, testCommands, files } from '../infrastructure/worktree.ts';
import { insist, obj, list, str, texts, ident, Wait, Interrupted, message, type Agent, type NodeKind } from './types.ts';
import {analysisPrompts, executionPrompts} from './agent-prompts.ts';
import type { Json } from '../workflow/index.ts';
import {validQuestions} from '../../shared/conversation.ts';
import type { ReviewResult } from '../../shared/execution-results.ts';
import { array, bool, field, object, ReplyFieldError, text } from './reply-contract.ts';

const textField = <K extends string>(key: K) => (raw: Record<string, unknown>) => ({[key]: text(raw[key], key)}) as Record<K, string>;
function optionalText(value: unknown, path: string) {
  if (value === undefined) return '';
  field(typeof value === 'string', path, '需要文本', value);
  return value.trim();
}
const verdictFields = (raw: Record<string, unknown>) => {
  const passed = bool(raw.passed, 'passed');
  const issues = array(raw.issues, 'issues', text);
  field(passed === !issues.length, 'passed', '审查结论与问题不一致', passed);
  return {passed, issues, suggestions: array(raw.suggestions ?? [], 'suggestions', text)};
};

function group(c: Context, kind: NodeKind, agents: Agent[], links: {
  from: string;
  to: string;
}[]) {
  c.update(r => {
    for (const a of agents) {
      const old = r.graph.nodes.find(n => n.id === a.id);
      insist(!old || old.kind === kind, '角色 ID 与其他节点冲突');
      if (!old) {
        r.graph.nodes.push({
          id: a.id,
          agentId: a.id,
          kind
        });
        r.graph.agents.push(a);
      }
    }
    for (const e of links) if (!r.graph.edges.some(x => x.from === e.from && x.to === e.to)) r.graph.edges.push(e);
  });
}

function fixed(c: Context, k: NodeKind) {
  return c.template.nodes.filter(n => n.kind === k).map(n => c.template.agents.find(a => a.id === n.id)!);
}
type Line = {
  speaker: string;
  text: string;
  round: number;
  topic: string;
};

async function discuss(c: Context, pass: number, review: boolean, brief: unknown) {
  const kind = review ? 'review_participant' : 'participant',
    host = review ? 'review_host' : 'host',
    k = `${pass}/${host}`,
    preset = fixed(c, kind);
  const {topics, actors} = await c.model(k + '/agenda', host,
    analysisPrompts.agenda(review), {
    brief,
    preset
  }, undefined, undefined, agenda => {
    if (Array.isArray(agenda.topics) && agenda.topics.length > 4) {
      throw new ReplyFieldError('topics', '议程最多 4 项，请合并相关事项', agenda.topics, true);
    }
    const topics = array(agenda.topics, 'topics', text);
    field(topics.length > 0, 'topics', '议程为空', topics);
    const actors = preset.length ? preset : array(agenda.agents, 'agents', (item, path) => {
      const value = object(item, path);
      const id = text(value.id, `${path}.id`);
      try { ident(id); } catch { throw new ReplyFieldError(`${path}.id`, '顾问 ID 无效', value.id); }
      return {id: `${review ? 'rev' : 'des'}${pass}_${id}`, role: text(value.role, `${path}.role`),
        prompt: text(value.prompt, `${path}.prompt`), task: text(value.task, `${path}.task`)};
    });
    field(actors.length >= 2 && actors.length <= 3 && new Set(actors.map(a => a.id.toLowerCase())).size === actors.length,
      'agents', '群聊须有 2–3 位不同顾问', actors);
    return {topics, actors};
  });
  group(c, kind, actors, actors.flatMap(a => [{
    from: host,
    to: a.id
  }, {
    from: a.id,
    to: host
  }]));
  const summaries: {
      topic: string;
      conclusion: string;
    }[] = [];
  const roundLimit = Math.min(3, c.template.maxRoundsPerTopic);
  for (const [i, topic] of topics.entries()) {
    let decision = '';
    let openIssue: {summary: string; options: string[]} | undefined;
    for (let round = 1; round <= roundLimit; round++) {
      const p = `${k}/${i}/${round}`,
        turn: Line[] = [],
        input = {
          brief,
          topic,
          topicId: `${k}/${i}`,
          summaries,
          history: turn,
          round,
          actors: actors.map(a => ({
            id: a.id,
            role: a.role
          })),
          ...(openIssue ? {openIssue} : {})
        };
      const savedRuling = c.pending(p + '/ruling');
      const selected = await c.model(p + '/select', host, analysisPrompts.select, input, undefined, undefined, raw => {
        const speakers = array(raw.speakers, 'speakers', text);
        field(speakers.length >= 2 && new Set(speakers).size === speakers.length &&
          speakers.every(id => actors.some(a => a.id === id)), 'speakers', '点名必须来自本群且不重复，并满足最少人数', speakers);
        return speakers;
      });
      for (const id of selected) {
        const said = await c.model(p + '/' + id, id, analysisPrompts.speech(review), input, undefined, undefined, textField('text'), 'text');
        const line = {
          topic,
          round,
          speaker: id,
          text: said.text
        };
        turn.push(line);
      }
      const vote = await c.model(p + '/decide', host, analysisPrompts.decide(review), input, undefined, undefined, raw => {
        const converged = bool(raw.converged, 'converged');
        const summary = text(raw.summary, 'summary');
        const options = raw.options === undefined ? undefined : array(raw.options, 'options', text);
        if (!converged && !savedRuling) field(validQuestions([{question: topic, options}]), 'options', '须提供不同的可裁决选项', options);
        return {converged, summary, options};
      });
      const {summary} = vote;
      if (vote.converged) {
        decision = summary;
        break;
      }
      if (round < roundLimit && !savedRuling) {
        openIssue = {summary, options: vote.options!};
      }
      if (round === roundLimit || savedRuling) {
        const question = `${topic}：${summary}`;
        const proposed = [{question, options:vote.options}];
        // Older cached decisions did not contain options. Offer the recorded
        // positions verbatim rather than inventing a preferred alternative.
        const positions = [...new Set(input.history.filter(line=>line.topic===topic && line.round===round).map(line=>line.text))].slice(0,10);
        const answer = c.ask(p + '/ruling', {
          kind: 'business',
          agentId: host,
          items: validQuestions(proposed) ? proposed : [{question,options:[...positions.map(s=>`采纳：${s}`),'本期暂不纳入该议题']}],
          question
        });
        decision = '用户裁决：' + answer;
        const ruling = {
          topic,
          round,
          speaker: 'user',
          text: str(answer)
        };
        input.history.push(ruling);
        const wrap = await c.model(p + '/summary', host, analysisPrompts.ruling, {
          ...input,
          decision
        }, undefined, undefined, textField('summary'), 'summary');
        decision += '；' + wrap.summary;
        break;
      }
    }
    summaries.push({
      topic,
      conclusion: decision
    });
  }
  return {
    summaries
  };
}

function publishAnalysis(c: Context, draft: string) {
  const ref = c.publishSpec(draft);
  c.update(r => {
    r.specRef = ref;
    r.phase = 'published';
    r.states.publish = 'done';
  });
  if (c.r.input.autoExecute) c.handoff();
}

export async function analysis(c: Context) {
  const inputText = c.r.input.text!;
  const facts = () => ({text: inputText, answers: c.publicAnswers()});
  let revision: {draft: string; issues: string[]; userGuidance?: string} | undefined;
  for (let pass = 1;; pass++) {
    c.stage('clarify' + pass, 'clarifying', pass);
    const briefing = await c.model(`clarify/${pass}`, 'host', analysisPrompts.clarify, {
      ...facts(),
      revision
    }, undefined, undefined, raw => {
      if (typeof raw.brief === 'string' && raw.brief.trim()) return {brief: raw.brief.trim()};
      if (typeof raw.question === 'string' && raw.question.trim() && validQuestions(raw.items)) {
        return {question: raw.question.trim(), items: raw.items};
      }
      return {brief: text(raw.brief, 'brief')};
    });
    let brief: string;
    if (briefing.question !== undefined) {
      const {question, items} = briefing;
      const answer = c.ask(`clarify/${pass}/plain-question`, {kind: 'business', agentId: 'host', question, items});
      ({brief} = await c.model(`clarify/${pass}/after-question`, 'host', analysisPrompts.afterClarification,
        {...facts(), clarification: {question, answer}, revision}, undefined, undefined, textField('brief')));
    } else {
      brief = briefing.brief;
    }
    c.stage('discuss' + pass, 'discussing', pass);
    const design = await discuss(c, pass, false, {...facts(), brief, issues: revision?.issues});
    const {markdown: draft} = await c.model(`draft/${pass}`, 'host', analysisPrompts.draft, {
      ...facts(), brief, decisions: design.summaries, revision
    }, undefined, undefined, textField('markdown'));
    c.stage('review' + pass, 'reviewing', pass);
    const review = await discuss(c, pass, true, {...facts(), draft});
    const verdict = await c.model(`verdict/${pass}`, 'review_host', analysisPrompts.verdict, {
      ...facts(), draft, decisions: review.summaries
    }, undefined, undefined, verdictFields);
    const {issues} = verdict;
    if (!issues.length) {
      publishAnalysis(c, draft);
      return;
    }
    let userGuidance: string | undefined;
    if (pass >= 2) {
      const question = '草稿仍有阻塞项，是否再定向修订一轮？';
      const key = `review-revision/${pass}`;
      c.ask(key, {
        kind: 'business',
        purpose: 'analysis-revision',
        agentId: 'review_host',
        question: [question, ...issues].join('\n'),
        items: [{question, options: ['再修订一轮', '结束分析并保留草稿']}]
      });
      const choice = c.pending(key)?.responses?.[0];
      if (!choice || ('option' in choice && choice.option !== 0)) return;
      if ('custom' in choice) userGuidance = choice.custom.trim();
    }
    revision = {draft, issues, userGuidance};
  }
}

function reviewDiff(dir: string, base: string, commit: string) {
  try {
    return git(dir, ['diff', '--no-ext-diff', '--no-textconv', base, commit]).slice(0, 96000);
  } catch {
    return '差异过大；根据文件清单用 read_file 分次检查。';
  }
}
type Task = Agent & {
  deps: string[];
};

function missingTask(task: Record<string, unknown>) {
  return task.task == null || typeof task.task === 'string' && !task.task.trim();
}

function replyId(value: unknown, path: string) {
  try { return ident(value); }
  catch { throw new ReplyFieldError(path, '需要以英文字母开头的有效 ID', value); }
}

function plannedTask(value: unknown, path: string) {
  const task = object(value, path);
  return {id: replyId(task.id, `${path}.id`), role: text(task.role, `${path}.role`),
    prompt: text(task.prompt, `${path}.prompt`), task: text(missingTask(task) ? task.prompt : task.task, `${path}.task`),
    deps: array(task.deps, `${path}.deps`, replyId)};
}

function requiredTexts(value: unknown, path: string) {
  const values = array(value, path, text);
  field(values.length > 0, path, '至少需要一项验收条件', value);
  return values;
}

export function executionResultFields(raw: Record<string, unknown>) {
  return {summary: text(raw.summary, 'summary'), checks: requiredTexts(raw.checks, 'checks')};
}

function plannedFields(raw: Record<string, unknown>, preset: boolean) {
  const checks = requiredTexts(raw.checks, 'checks');
  const tasks = preset ? [] : array(raw.tasks, 'tasks', plannedTask);
  if (!preset) field(tasks.length > 0, 'tasks', '至少需要一项任务', tasks);
  const ids = new Set(tasks.map(task => task.id.toLowerCase()));
  field(ids.size === tasks.length, 'tasks', '任务 ID 重复', tasks);
  tasks.forEach((task, i) => field(new Set(task.deps).size === task.deps.length &&
    task.deps.every(id => id !== task.id && tasks.some(dep => dep.id === id)), `tasks[${i}].deps`, '依赖必须是不重复的同轮前置任务', task.deps));
  const done = new Set<string>();
  while (done.size < tasks.length) {
    const next = tasks.find(task => !done.has(task.id) && task.deps.every(dep => done.has(dep)));
    field(next, 'tasks', '任务依赖不能成环', tasks);
    done.add(next.id);
  }
  return {checks, tasks};
}

export function canRecoverPlanReply(reply: unknown) {
  try {
    const plan = obj(reply);
    const tasks = list(plan.tasks);
    if (!texts(plan.checks).length || !tasks.some(task => missingTask(obj(task)))) return false;
    plannedFields(plan, false);
    return true;
  } catch {
    return false;
  }
}

function planTasks(c: Context, planned: Task[], round: number) {
  const preset = round === 1 ? fixed(c, 'executor') : [];
  let tasks: Task[];
  if (preset.length) tasks = preset.map(a => ({
    ...a,
    deps: c.template.edges.filter(e => e.to === a.id && preset.some(p => p.id === e.from)).map(e => e.from)
  }));
  else {
    tasks = planned.map(a => ({
      ...a,
      id: `r${round}_${a.id}`,
      deps: a.deps.map(id => `r${round}_${id}`)
    }));
  }
  const links = tasks.flatMap(t => [...(t.deps.length ? t.deps : ['planner']).map(from => ({
    from,
    to: t.id
  })), {
    from: t.id,
    to: 'merge'
  }]);
  group(c, 'executor', tasks, preset.length ? [] : links);
  validate('execution', c.r.graph);
  return tasks;
}

async function alignment(c: Context, key: string, branch: string, commit: string) {
  for (let i = 0;; i++) {
    const q = c.pending(`${key}/${i}`);
    if (q && q.answer === undefined) throw new Wait();
    try {
      checkRoot(c.root, branch, commit);
      return;
    } catch (e) {
      c.ask(`${key}/${i}`, {
        kind: 'business',
        agentId: 'merge',
        question: message(e) + '。请恢复到 ' + commit + ' 后回答，或取消运行。'
      });
    }
  }
}

async function prepare(c: Context, key: string, base: string, parents: string[]) {
  const dir = await c.effect(key + '/tree', () => tree(c.root, base));
  for (let i = 0; i < parents.length; i++) {
    const p = parents[i],
      step = key + '/parent/' + i;
    if (c.value(step)) continue;
    let conflict = c.value<string>(step + '/conflict');
    if (!conflict) {
      if (c.value(step + '/started')) {
        try {
          git(dir, ['merge-base', '--is-ancestor', p, 'HEAD']);
          c.keep(step, true);
          continue;
        } catch {
          throw new Interrupted('合并结果不明，请检查 ' + dir);
        }
      }
      c.keep(step + '/started', true);
      try {
        integrate(dir, [p]);
      } catch (e) {
        conflict = c.keep(step + '/conflict', message(e));
      }
    }
    if (conflict) {
      const paths = git(dir, ['diff', '--name-only', '--diff-filter=U', '-z']).split('\0').filter(Boolean);
      if (paths.length) {
        const resolution = await c.model(step + '/resolve', 'merge', executionPrompts.resolve, {
          spec: c.executionSpec(),
          specRef: c.r.specRef,
          conflicts: paths,
          parents
        }, {
          cwd: dir,
          write: true,
          conflicts: paths
        }, 'resolve', raw => ({resolved: bool(raw.resolved, 'resolved'), reason: text(raw.reason, 'reason')}));
        if (resolution.resolved === true) {
          const done = await c.effect(step + '/resolve-commit', () => {
            for (const path of paths) {
              let text;
              try {
                text = files(dir, 'read_file', {
                  path
                });
              } catch {
                return false;
              }
              if (typeof text !== 'string' || /^(<{7}|={7}|>{7})( |$)/m.test(text)) return false;
            }
            git(dir, ['add', '--', ...paths]);
            git(dir, ['commit', '--no-edit']);
            return true;
          });
          if (done) {
            c.keep(step, true);
            continue;
          }
        }
        conflict = resolution.reason;
      }
      for (let retry = 0;; retry++) {
        c.ask(`${key}/conflict/${i}/${retry}`, {
          kind: 'business',
          agentId: 'merge',
          question: `工作树 ${dir} 合并 ${p} 存在冲突。请在该工作树解决并提交或取消运行。${conflict}`
        });
        try {
          git(dir, ['merge-base', '--is-ancestor', p, 'HEAD']);
          insist(clean(dir), '仍有未提交文件');
          break;
        } catch {/* ask again */}
      }
    }
    c.keep(key + '/parent/' + i, true);
  }
  return dir;
}

export async function execution(c: Context) {
  const spec = c.executionSpec(), initial = c.executionBaseline();
  let base = initial.head,
    feedback: unknown = null;
  const required = new Set<string>();
  for (let round = 1;; round++) {
    const k = 'exec/' + round,
      common = {
        spec,
        specRef: c.r.specRef,
        initialBase: initial.head,
        base,
        round
      };
    c.stage(k + '/plan', round === 1 ? 'planning' : 'repairing', round);
    const prepared = round === 1 && c.preparedChecks();
    const preset = round === 1 ? fixed(c, 'executor') : [];
    const plan = prepared ? {checks: prepared, tasks: []} : await c.model(k + '/plan', 'planner', executionPrompts.plan, {
      ...common,
      feedback,
      required: [...required],
      preset
    }, undefined, 'plan', raw => plannedFields(raw, preset.length > 0));
    plan.checks.forEach(s => required.add(s));
    const tasks = planTasks(c, plan.tasks, round),
      results = new Map<string, {
        commit: string;
        checks: string[];
        summary: string;
      }>();
    c.recordRoundTasks(round, tasks.map(t => t.id));
    c.stage(k + '/exec', 'executing', round);
    while (results.size < tasks.length) {
      const ready = tasks.filter(t => !results.has(t.id) && t.deps.every(id => results.has(id)));
      insist(ready.length, '任务依赖无法满足');
      const completed = await Promise.allSettled(ready.map(async t => {
        const key = k + '/' + t.id,
          dir = await prepare(c, key, base, t.deps.map(id => results.get(id)!.commit));
        const before = c.value<string>(key + '/base') ?? c.keep(key + '/base', head(dir));
        const hasEvidence = () => c.value(key + '/inspected') || c.value(key + '/evidence');
        const reply = await c.model(key, t.id, executionPrompts.execute, {
          ...common,
          task: t.task,
          required: [...required],
          dependencies: t.deps.map(id => results.get(id))
        }, {
          cwd: dir,
          write: true
        }, 'execute', raw => {
          const unchanged = (c.value<string>(key + '/commit') ?? head(dir)) === before && clean(dir);
          if (unchanged) insist(hasEvidence(),
            '任务没有变更或可验证的无变更说明：' + t.id);
          const noChangeReason = optionalText(raw.noChangeReason, 'noChangeReason') || c.value<string>(key + '/no-change-reason');
          if (unchanged) field(noChangeReason, 'noChangeReason', '任务未提供可复核的 noChangeReason', raw.noChangeReason);
          return {...executionResultFields(raw), noChangeReason};
        });
        const {summary, checks, noChangeReason} = reply;
        const result = (commit: string) => ({commit, summary, checks});
        const commit = await c.effect(key + '/commit', () => commitWork(dir), saved =>
          saved !== before || (hasEvidence() && noChangeReason) ? {result: result(saved)} : undefined);
        if (commit === before) {
          insist(hasEvidence(), '任务没有变更或可验证的无变更说明：' + t.id);
          insist(noChangeReason, '任务未提供可复核的 noChangeReason：' + t.id);
        }
        return {id: t.id, result: result(commit)};
      }));
      const errors = completed.filter(x => x.status === 'rejected');
      if (errors.length) throw (errors.find(x => !(x.reason instanceof Wait)) ?? errors[0]).reason;
      for (const entry of completed) if (entry.status === 'fulfilled') results.set(entry.value.id, entry.value.result);
    }
    const entries = Array.from(results, ([id, result]) => ({
      id,
      ...result
    }));
    for (const e of entries) for (const check of e.checks) required.add(e.id + ': ' + check);
    c.stage(k + '/merge', 'merging', round);
    const dir = await prepare(c, k + '/integration', base, entries.map(e => e.commit));
    const merged = await c.model(k + '/summary', 'merge', executionPrompts.summary, {
      ...common,
      entries,
      checks: [...required]
    }, undefined, 'summary', textField('summary'), 'summary');
    const {summary} = merged;
    const candidate = head(dir);
    if (!c.value(k + '/merged')) {
      if (c.value(k + '/publishing')) {
        try {
          checkRoot(c.root, initial.branch, candidate);
          c.keep(k + '/merged', candidate);
        } catch {
          throw new Interrupted('合入结果不明，请检查所选分支与候选提交 ' + candidate);
        }
      } else {
        await alignment(c, k + '/align', initial.branch, base);
        c.keep(k + '/publishing', true);
        c.keep(k + '/merged', fastForward(c.root, initial.branch, base, candidate));
      }
    }
    const commit = c.value<string>(k + '/merged')!;
    c.stage(k + '/review', 'merged_pending_review', round);
    if (c.r.round === round && c.r.mergedCommit !== commit) c.update(r => {
      r.mergedCommit = commit;
      delete r.review;
    });
    const reviewDir = await c.effect(k + '/review-tree', () => tree(c.root, commit));
    const reviewKey = k + '/inspection';
    const commands = c.value<string[]>(reviewKey + '/test-commands') ?? c.keep(reviewKey + '/test-commands', testCommands(reviewDir));
    const inspection = await c.model(reviewKey, 'review', executionPrompts.inspection, {
      ...common,
      summary,
      checks: [...required],
      commit,
      requiredTestCommands: commands,
      changed: git(dir, ['diff', '--stat', initial.head, commit]),
      diff: reviewDiff(dir, initial.head, commit),
      entries
    }, {
      cwd: reviewDir,
      write: false
    }, 'inspection', raw => ({rows: array(raw.items, 'items', (value, path) => {
      const row = object(value, path);
      return {check: text(row.check, `${path}.check`), passed: bool(row.passed, `${path}.passed`),
        evidence: text(row.evidence, `${path}.evidence`)};
    }), issues: array(raw.issues, 'issues', text), suggestions: array(raw.suggestions ?? [], 'suggestions', text),
      noTestsReason: optionalText(raw.noTestsReason, 'noTestsReason')}));
    const {rows, issues, suggestions, noTestsReason} = inspection;
    for (const check of required) if (rows.filter(r => r.check === check && r.passed).length !== 1 || rows.some(r => r.check === check && !r.passed)) issues.push('未通过或未验证：' + check);
    const evidence = Object.values(c.value<Record<string, Json>>(reviewKey + '/evidence') ?? {});
    for (const command of commands) if (!evidence.some(v => obj(v).command === command && obj(v).ok === true)) issues.push('必要测试未成功运行：' + command);
    if (evidence.length ? evidence.some(v => !obj(v).ok) : c.value(reviewKey + '/test-requested') || !noTestsReason) issues.push('缺少成功的测试记录或无适用测试的替代证据');
    const review = {
      reviewedCommit: commit,
      verdict: issues.length ? 'failed' : 'passed',
      items: rows,
      issues,
      evidence,
      noTestsReason
    } as const;
    if (c.r.round === round) {
      const result: ReviewResult = {reviewedCommit: commit, verdict: review.verdict, items: rows, issues, suggestions,
        ...(noTestsReason ? {noTestsReason} : {})};
      c.update(r => {
        r.review = {...review, suggestions};
        r.reviewResults = {...r.reviewResults, [round]: result};
      });
    }
    if (!issues.length) {
      await alignment(c, k + '/deliver', initial.branch, commit);
      c.recordDelivery(k + '/deliver', commit);
      c.update(r => {
        r.phase = 'delivered';
        r.states.deliver = 'done';
      });
      return;
    }
    base = commit;
    feedback = {
      entries,
      issues,
      review
    };
  }
}
