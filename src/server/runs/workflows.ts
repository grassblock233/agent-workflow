import type { WorkflowContext as Context } from './context.ts';
import { agent, validate } from './diagram.ts';
import { checkRoot, clean, commitWork, fastForward, git, head, integrate, tree, testCommands, files } from '../infrastructure/worktree.ts';
import { insist, obj, list, str, texts, ident, Wait, Interrupted, message, scopedAnalysisVersion, type Agent, type NodeKind } from './types.ts';
import type { Json } from '../workflow/index.ts';
import {validQuestions} from '../../shared/conversation.ts';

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

type DiscussionScope = 'simple' | 'complex';
const reviewStandard = '只用用户明确要求、已确认决定和交付物正常使用所必需的条件判定阻塞。每个阻塞项说明对应要求、草案缺口和用户可观察的影响。可逆的实现偏好和非必要的精度放在建议中。';

async function discuss(c: Context, pass: number, review: boolean, brief: unknown, scope?: DiscussionScope) {
  const kind = review ? 'review_participant' : 'participant',
    host = review ? 'review_host' : 'host',
    k = `${pass}/${host}`,
    preset = fixed(c, kind);
  const agendaContract = `列出待决议题，再按议程设计至少两种角色。${review ? '用短句写待核查的问题，不复述设计稿。' : '用短句写待决定的事项，不复述原需求。'}已有角色时沿用，id 用不同的英文字母开头标识。JSON 示例：{"topics":["离线时如何保存？"],"agents":[{"id":"ux","role":"体验顾问","prompt":"关注用户操作","task":"检查离线反馈"},{"id":"data","role":"数据顾问","prompt":"关注数据一致性","task":"检查离线保存"}]}`;
  const agendaLimit = scope === 'simple' ? 1 : 4;
  const agenda = await c.model(k + '/agenda', host, scope
    ? `${agendaContract} 输出 ${scope === 'simple' ? '恰好 1 个统合议题和 2 位顾问' : '1–4 个议题和 2–3 位顾问'}。按交付风险组织议题，合并相关约束。角色的职责和提示词各写一句。${review ? reviewStandard : '优先解决影响交付物的选择，把容易调整的实现细节交给执行者。'}`
    : agendaContract, {
    brief,
    preset
  });
  const topics = texts(agenda.topics);
  insist(topics.length, '议程为空');
  insist(!scope || topics.length <= agendaLimit, `议程最多 ${agendaLimit} 项，请合并相关事项`);
  const actors = preset.length ? preset : list(agenda.agents).map(agent).map(a => ({
    ...a,
    id: `${review ? 'rev' : 'des'}${pass}_${a.id}`
  }));
  insist(actors.length >= 2 && new Set(actors.map(a => a.id)).size === actors.length, '群聊至少需要两个不同角色');
  insist(!scope || actors.length <= (scope === 'simple' ? 2 : 3), '议程提供的顾问数量超限');
  group(c, kind, actors, actors.flatMap(a => [{
    from: host,
    to: a.id
  }, {
    from: a.id,
    to: host
  }]));
  const history: Line[] = [],
    summaries: {
      topic: string;
      conclusion: string;
    }[] = [];
  const roundLimit = scope === 'simple' ? 1 : c.template.maxRoundsPerTopic;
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
          history: scope ? turn : history,
          round,
          actors: actors.map(a => ({
            id: a.id,
            role: a.role
          })),
          ...(scope && openIssue ? {openIssue} : {})
        };
      const selection = '按发言先后点名，只列输入中的角色 ID，不解释点名理由。JSON 示例：{"speakers":["角色ID"]}';
      const selected = texts((await c.model(p + '/select', host, scope
        ? `${selection} ${scope === 'simple' ? '两位顾问都必须点名，让后发言者回应前一位。' : '每轮至少点名两位顾问，以便交叉核对。'}`
        : selection, input)).speakers);
      insist(selected.length && new Set(selected).size === selected.length && selected.every(id => actors.some(a => a.id === id)), '点名必须来自本群且不重复');
      insist(!scope || selected.length >= 2, '每轮至少需要两位顾问');
      for (const id of selected) {
        const speech = '回应此议题和此前公开观点，返回 {text:"公开发言"}。';
        const said = await c.model(p + '/' + id, id, scope
          ? `${speech} 最多三句话，提出一个具体方案或关键缺口。有同轮发言时，先回应其观点，再补充能改变决定的信息。${review ? reviewStandard : ''}`
          : speech, input);
        const line = {
          topic,
          round,
          speaker: id,
          text: str(said.text)
        };
        (scope ? turn : history).push(line);
      }
      const decisionContract = '判断分歧是否已解决。合并重复观点，不逐人转述发言。已收敛只写结论及必要条件；未收敛只写分歧与选择的影响，并列出至少两个可裁决的不同方案。JSON 示例：{"converged":false,"summary":"是否离线保存：本地暂存可离线编辑，但需要处理同步冲突。","options":["本地暂存后同步","仅在线保存"]}';
      const vote = await c.model(p + '/decide', host, scope
        ? `${decisionContract} 仅在需要用户选择且选项会实质改变交付时返回未收敛。能由明确要求判定的草案缺口直接记入结论。低风险偏好由主持人决定。结论、分歧和选项均用短句。${review ? reviewStandard : ''}`
        : decisionContract, input);
      insist(typeof vote.converged === 'boolean', '缺少收敛判断');
      const summary = str(vote.summary);
      if (vote.converged) {
        decision = summary;
        break;
      }
      if (scope && round < roundLimit) {
        insist(validQuestions([{question: topic, options: vote.options}]), '未收敛议题须提供可裁决的选项');
        openIssue = {summary, options: texts(vote.options)};
      }
      if (round === roundLimit) {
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
        const wrap = await c.model(p + '/summary', host, '记录用户裁决，不得改变决定。只写决定及必要条件，不回顾讨论。JSON 示例：{"summary":"仅在线保存，断网时保留当前输入。"}', {
          ...input,
          decision
        });
        decision += '；' + str(wrap.summary);
      }
    }
    summaries.push({
      topic,
      conclusion: decision
    });
  }
  return {
    history,
    summaries
  };
}

export async function analysis(c: Context) {
  if (c.r.graphVersion === scopedAnalysisVersion) return scopedAnalysis(c);
  const rounds: {
    brief: unknown;
    draft: string;
    issues: string[];
    decisions: unknown;
  }[] = [];
  for (let pass = 1;; pass++) {
    c.stage('clarify' + pass, 'clarifying', pass);
    const brief = await c.model(`clarify/${pass}`, 'host', '整理需求；仅当关键信息缺失时使用 ask_user。直接问缺失信息，不复述原需求、已答问题或重复观点。工具参数示例：{"question":"断网时需要编辑吗？","items":[{"question":"断网时需要编辑吗？","options":["需要","不需要"]}]}。简报保留目标、已答决定、约束和未决事项。JSON 示例：{"brief":"需要离线编辑；同步冲突策略待定。"}', {
      text: c.r.input.text,
      rounds
    });
    const facts = {
      text: c.r.input.text,
      brief: str(brief.brief),
      previous: rounds,
      answers: c.publicAnswers()
    };
    c.stage('discuss' + pass, 'discussing', pass);
    const discussion = await discuss(c, pass, false, facts);
    const draft = str((await c.model(`draft/${pass}`, 'host', '撰写含目标、非目标、设计决定、约束和验收结果的规格。合并重复表述，保留完整规格，不受讨论摘要长度限制。JSON 示例：{"markdown":"# 设计规格\\n\\n完整 Markdown 正文"}', {
      ...facts,
      discussion
    })).markdown);
    c.stage('review' + pass, 'reviewing', pass);
    const review = await discuss(c, pass, true, {
      draft,
      discussion,
      brief
    });
    const verdict = await c.model(`verdict/${pass}`, 'review_host', '独立审查规格。每个问题用短句指出规格位置及缺口，相同问题只列一次，不复述设计稿。通过时 issues 必须为空。JSON 示例：{"passed":false,"issues":["离线保存：缺少同步冲突的验收条件。"]}', {
      draft,
      review,
      discussion
    });
    const issues = texts(verdict.issues);
    insist(verdict.passed === (issues.length === 0), '审查结论与问题不一致');
    if (issues.length) {
      rounds.push({
        brief,
        draft,
        issues,
        decisions: {
          discussion,
          review
        }
      });
      continue;
    }
    publishAnalysis(c, draft);
    return;
  }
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

async function scopedAnalysis(c: Context) {
  const text = c.r.input.text!;
  const facts = () => ({text, answers: c.publicAnswers()});
  let revision: {draft: string; issues: string[]; userGuidance?: string} | undefined;
  for (let pass = 1;; pass++) {
    c.stage('clarify' + pass, 'clarifying', pass);
    let briefing = await c.model(`clarify/${pass}`, 'host', '整理需求。简报归纳目标、约束、已确认决定和未决事项。只有缺失信息会改变交付结果时才使用 ask_user。需要提问时必须调用 ask_user 工具，不能把工具参数当作普通 JSON 回复。工具参数示例：{"question":"断网时需要编辑吗？","items":[{"question":"断网时需要编辑吗？","options":["需要","不需要"]}]}。单一交付物、目标明确、实现选择可逆时为 simple。只有多个交付物、外部系统或相互冲突的约束确实需要独立讨论时才用 complex。修订时只澄清尚未解决的阻塞项。JSON 示例：{"brief":"单页展示鹈鹕骑自行车。","scope":"simple"}', {
      ...facts(),
      revision
    });
    if ((typeof briefing.brief !== 'string' || !briefing.brief.trim() || !['simple', 'complex'].includes(String(briefing.scope))) &&
      typeof briefing.question === 'string' && briefing.question.trim() && validQuestions(briefing.items)) {
      const question = briefing.question.trim();
      const answer = c.ask(`clarify/${pass}/plain-question`, {
        kind: 'business',
        agentId: 'host',
        question,
        items: briefing.items
      });
      briefing = await c.model(`clarify/${pass}/after-question`, 'host',
        '根据需求和用户对补充问题的回答，返回需求简报 brief 与讨论规模 scope。brief 归纳目标、约束、已确认决定和未决事项。scope 只能是 simple 或 complex。用户回答是事实，不要重复提问。不得把 question/items 作为普通回复。JSON 示例：{"brief":"单页介绍杭州，面向中文游客并突出景点和交通。","scope":"simple"}',
        {...facts(), clarification: {question, answer}, revision});
    }
    const brief = str(briefing.brief);
    insist(briefing.scope === 'simple' || briefing.scope === 'complex', '需求澄清须给出讨论规模');
    const scope = briefing.scope;
    c.stage('discuss' + pass, 'discussing', pass);
    const design = await discuss(c, pass, false, {...facts(), brief, issues: revision?.issues}, scope);
    const draft = str((await c.model(`draft/${pass}`, 'host', '撰写可直接交接的 Markdown 规格。保留用户明确要求和裁决，用可观察结果描述验收。可逆的实现选择交给执行者。按需求规模控制篇幅，简单需求用短条目写清目标、交付和验收。若有上一稿，只修复仍未解决的阻塞项并保持其他已定事项。JSON 示例：{"markdown":"# 设计规格\\n\\n## 交付\\n单页展示正在骑自行车的鹈鹕。"}', {
      ...facts(), brief, decisions: design.summaries, revision
    })).markdown);
    c.stage('review' + pass, 'reviewing', pass);
    const review = await discuss(c, pass, true, {...facts(), draft}, scope);
    const verdict = await c.model(`verdict/${pass}`, 'review_host', `独立审查草案。结合审查结论逐项核对需求。${reviewStandard} issues 仅列阻塞项，每项一句。suggestions 记录可选建议。通过时 issues 必须为空。JSON 示例：{"passed":false,"issues":["用户要求离线打开，草案依赖远程图片，断网时看不到插画。"],"suggestions":[]}`, {
      ...facts(), draft, decisions: review.summaries
    });
    const issues = texts(verdict.issues);
    if (verdict.suggestions !== undefined) texts(verdict.suggestions);
    insist(verdict.passed === (issues.length === 0), '审查结论与问题不一致');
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

function plannedTask(value: unknown) {
  const task = obj(value);
  const a = agent(missingTask(task) ? {...task, task: task.prompt} : task);
  return {...a, deps: texts(task.deps).map(ident)};
}

export function canRecoverPlanReply(reply: unknown) {
  try {
    const plan = obj(reply);
    const tasks = list(plan.tasks);
    if (!texts(plan.checks).length || !tasks.some(task => missingTask(obj(task)))) return false;
    const parsed = tasks.map(plannedTask);
    const ids = new Set(parsed.map(task => task.id));
    return ids.size === parsed.length && parsed.every(task => task.deps.every(id => ids.has(id)));
  } catch {
    return false;
  }
}

function planTasks(c: Context, raw: unknown, round: number) {
  const preset = round === 1 ? fixed(c, 'executor') : [];
  let tasks: Task[];
  if (preset.length) tasks = preset.map(a => ({
    ...a,
    deps: c.template.edges.filter(e => e.to === a.id && preset.some(p => p.id === e.from)).map(e => e.from)
  }));
  else {
    tasks = list(raw).map(plannedTask).map(a => ({
      ...a,
      id: `r${round}_${a.id}`,
      deps: a.deps.map(id => `r${round}_${id}`)
    }));
  }
  insist(tasks.length && new Set(tasks.map(t => t.id)).size === tasks.length, '任务为空或重复');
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
        const resolution = await c.model(step + '/resolve', 'merge', '仅在不改变需求取舍的前提下，用文件工具合并冲突文件并去除冲突标记；否则说明要用户决定的问题。reason 只写解决结果或待裁决的问题，不复述 diff。返回 {resolved:boolean,reason:"理由"}。', {
          spec: c.executionSpec(),
          specRef: c.r.specRef,
          conflicts: paths,
          parents
        }, {
          cwd: dir,
          write: true,
          conflicts: paths
        }, 'resolve');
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
        conflict = str(resolution.reason);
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
    const plan = prepared ? {checks: prepared} : await c.model(k + '/plan', 'planner', '结合规格、已有任务和审查问题编排；阻塞时用 ask_user。只安排完成规格和解决审查阻塞项所需的任务。沿用已确定的验收条件，仅补充规格所需的缺项。每项任务必填非空 id、role、prompt 和 task，prompt 写简短角色指令，task 写清工作边界与交付结果，不复述整份规格。id 使用英文字母开头，deps 只列同轮前置任务的 id，依赖不得成环。JSON 示例：{"checks":["页面可离线打开"],"tasks":[{"id":"page","role":"实现者","prompt":"按规格实现","task":"创建可离线打开的单页","deps":[]}]}。', {
      ...common,
      feedback,
      required: [...required],
      preset: round === 1 ? fixed(c, 'executor') : []
    }, undefined, 'plan');
    const checks = texts(plan.checks);
    insist(checks.length, '缺少整体验收条件');
    checks.forEach(s => required.add(s));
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
        const reply = await c.model(key, t.id, '在分配工作树完成任务。需要修改时使用文件工具，必要时请求 shell。summary 只写变更结果和必要的验证结论，checks 只列任务级验收要点，不可削弱上级条件。产生文件变更时返回 {"summary":"变更说明","checks":["任务验收条件"]}。无文件变更时必须实际验证，返回 {"summary":"验收结论","checks":["任务验收条件"],"noChangeReason":"无需修改的原因及可复核的检查证据"}。', {
          ...common,
          task: t.task,
          required: [...required],
          dependencies: t.deps.map(id => results.get(id))
        }, {
          cwd: dir,
          write: true
        }, 'execute');
        const added = texts(reply.checks);
        insist(added.length, '缺少任务验收条件');
        const summary = str(reply.summary),
          commit = await c.effect(key + '/commit', () => commitWork(dir));
        if (commit === before) {
          insist(c.value(key + '/inspected') || c.value(key + '/evidence'), '任务没有变更或可验证的无变更说明：' + t.id);
          if (typeof reply.noChangeReason !== 'string' || !reply.noChangeReason.trim()) {
            await c.repairNoChangeReason(key, t.id, t.task, summary, added);
          }
        }
        return {
          id: t.id,
          result: {
            commit,
            checks: added,
            summary
          }
        };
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
    const merged = await c.model(k + '/summary', 'merge', '汇总提交，简述集成结果，保留每项验收条件及其来源（整体规划或任务 ID），不可删除原始条件，不逐项复述任务摘要。返回 {summary:"集成说明"}。', {
      ...common,
      entries,
      checks: [...required]
    }, undefined, 'summary');
    const summary = str(merged.summary);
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
    const inspection = await c.model(reviewKey, 'review', '独立审查实际代码及 diff，使用 shell 运行适用的单元测试。requiredTestCommands 中每条均需原样单独运行。逐项核对 checks，原样返回每个 check 字符串；evidence 给出足以复核的文件位置、测试结果或实际观察，不粘贴日志。issues 仅记录违反规格、已确认验收条件或交付必需条件的阻塞项，说明对应要求、实际缺口和证据。可选改进、非阻塞风险、已确认设计取舍放在 suggestions。没有阻塞项时 issues 为空。返回 {items:[{check,passed:boolean,evidence:"具体证据"}],issues:[],suggestions:[],noTestsReason:"确无适用测试时给出理由及替代证据，否则为空"}。不得把未执行的必要测试视为通过。', {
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
    }, 'inspection');
    const rows = list(inspection.items).map(v => {
      const row = obj(v);
      insist(typeof row.passed === 'boolean', '无效审查结论');
      return {
        check: str(row.check),
        passed: row.passed,
        evidence: str(row.evidence)
      };
    });
    const issues = texts(inspection.issues);
    const suggestions = texts(inspection.suggestions ?? []);
    for (const check of required) if (rows.filter(r => r.check === check && r.passed).length !== 1 || rows.some(r => r.check === check && !r.passed)) issues.push('未通过或未验证：' + check);
    const evidence = Object.values(c.value<Record<string, Json>>(reviewKey + '/evidence') ?? {});
    for (const command of commands) if (!evidence.some(v => obj(v).command === command && obj(v).ok === true)) issues.push('必要测试未成功运行：' + command);
    if (evidence.length ? evidence.some(v => !obj(v).ok) : c.value(reviewKey + '/test-requested') || !String(inspection.noTestsReason ?? '').trim()) issues.push('缺少成功的测试记录或无适用测试的替代证据');
    const review = {
      reviewedCommit: commit,
      verdict: issues.length ? 'failed' : 'passed',
      items: rows,
      issues,
      evidence,
      noTestsReason: String(inspection.noTestsReason ?? '')
    };
    if (c.r.round === round) c.update(r => {
      r.review = {...review, suggestions};
    });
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
