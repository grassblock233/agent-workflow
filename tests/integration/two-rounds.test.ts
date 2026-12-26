import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync, readFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Reply, Request } from '@weave/llm-api';
import { environment, clarify, reply, selection, secondSelection, closeTopic } from '../fixtures/business';
import { call, answer } from '../fixtures/model';

const requirement =
  '# 删除笔记\n删除前用户可以确认或取消。取消不发删除请求，笔记和原列表顺序不变。\n确认成功后移除该项。失败时保留内容并提示错误。';
const design =
  '点击删除打开确认框，展示笔记标题。取消时关闭弹窗，列表和顺序不变，不请求删除。\n\n确认后调用现有服务的删除接口。等待期间禁止重复提交。成功后从列表移除，失败后保留笔记并显示错误。\n\n验证时分别尝试取消、确认、快速双击和服务端失败，观察列表及网络请求次数。';
const failed = '未通过。确认和取消正常，但快速双击产生两次请求。请在请求进行中禁用确认按钮，并增加回归测试。';
const passed =
  '通过。取消不会发起请求，确认成功后移除目标笔记，快速双击仅发出一次请求，服务失败时保留笔记并显示错误。';
const summary = '已完成删除确认、取消保护、重复提交防护与失败提示。第二轮验证通过，结果可在交付分支查看。';
const files: Record<string, [string, string]> = {
  A: [
    'dialog.cjs',
    `const remove=require('./api.cjs');
module.exports=(list,request)=>{let action=()=>remove(list,request);
try{action=require('./guard.cjs')(action)}catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e}
return confirm=>confirm?action():list};`,
  ],
  B: [
    'api.cjs',
    `module.exports=async function remove(list,request){try{await request();list.shift()}catch(e){list.error=e.message}}`,
  ],
  C: [
    'delete.test.cjs',
    `const test=require('node:test'),assert=require('node:assert/strict'),dialog=require('./dialog.cjs');
test('确认、取消、失败和双击',async()=>{
const list=['A','B'];let requests=0;
const submit=dialog(list,async()=>{requests++});
submit(false);assert.deepEqual(list,['A','B']);assert.equal(requests,0);
await submit(true);assert.deepEqual(list,['B']);assert.equal(requests,1);
await dialog(list,async()=>{throw Error('error')})(true);
assert.equal(list.error,'error');assert.equal(list[0],'B');
await Promise.all([submit(true),submit(true)]);assert.equal(requests,2);
});`,
  ],
  D2: [
    'guard.cjs',
    `module.exports=fn=>{let pending;return ()=>pending??=fn().finally(()=>pending=undefined)}`,
  ],
};
function plan(names: string[], reuse?: string, revisionIds?: string[]) {
  return answer(
    '',
    ...names.map((name) => call('create_agent', { name, template: 'executor' }, 'create-' + name)),
    ...names.map((member) =>
      call(
        'create_task',
        {
          id: member,
          title: member,
          member,
          description: '实现' + member,
          ...(reuse && { revisionIds, files: ['guard.cjs'] }),
          target: files[member][0],
          verification: '运行删除测试',
          tree: ['B', 'C'].includes(member) ? 'W2' : 'W1',
          depends: member === 'C' ? ['B'] : [],
        },
        'task-' + member,
      ),
    ),
    call('finalize_plan', reuse ? { reuse } : {}),
  );
}
const submit = (id: string) =>
  answer(
    '',
    call('write_file', { path: files[id][0], content: files[id][1] }),
    call('submit_task_result', { files: [files[id][0]] }),
  );
function result(r: Request) {
  const block = r.messages.at(-1)?.content[0];
  assert.ok(block?.type === 'tool-result');
  return JSON.parse(block.content);
}
function verify(pass: boolean, ids: string[] = []) {
  return [
    answer(pass ? summary : '第一轮总结'),
    answer(
      '',
      call('shell', {
        command: 'node --permission --allow-fs-read=. --test --experimental-test-isolation=none delete.test.cjs',
      }),
    ),
    (r: Request) => {
      assert.match(JSON.stringify(r.messages.at(-1)), /确认、取消、失败和双击/);
      return answer('', call('list_evidence'));
    },
    (r: Request) => {
      const [fact] = result(r);
      assert.equal(fact.code, pass ? 0 : 1);
      assert.equal(fact.success, pass);
      return answer(
        '',
        call('submit_review', { verdict: pass ? 'passed' : 'failed', evidenceRefs: [fact.ref],
          ...(pass && { checks: ids.map(revisionId => ({
            revisionId, resolved:true, result:'删除测试通过', evidenceRefs:[fact.ref],
          })) }),
          ...(!pass && { issues: ['快速双击','两次请求','确认和取消','回归测试'].map((title,index) => ({
            title, severity: 'major', reason: title, suggestion: '建议-' + index, locations: [], evidenceRefs: [fact.ref],
          })) }) }),
      );
    },
    answer(pass ? passed : failed),
    answer(JSON.stringify({ result: pass })),
  ];
}
function prompt(r: Request) {
  const block = r.messages.at(-1)?.content[0];
  assert.ok(block?.type === 'text', '期望文本提示');
  return block.text;
}
/** 读取团队激活后的首次协调提示与末尾任务板 JSON。 */
function consulted(r: Request, reason: RegExp) {
  const text = prompt(r);
  assert.match(text, reason);
  const json = JSON.parse(text.split('\n').at(-1)!);
  const id = (name: string) => {
    const found = json.members.find((member: { name: string }) => member.name === name);
    assert.ok(found, '缺少成员 ' + name);
    return found.id as string;
  };
  return { text, json, id };
}
/** 团队激活：supervisor 唤醒可立即认领的候选成员。 */
function wake(...names: string[]) {
  return (r: Request): Reply => {
    const { id } = consulted(r, /团队已激活/);
    return answer(
      '',
      ...names.map((name) =>
        call('send_message', { to: id(name), body: name + ' 任务就绪，请认领' }, 'notify-' + name),
      ),
    );
  };
}
function claim(member: string, task: string, revision = 1) {
  return (r: Request): Reply => {
    const history = JSON.stringify(r.messages);
    assert.match(history, /这是协调调用/);
    assert.ok(history.includes(member + ' 任务就绪'), '成员未收到通知: ' + member);
    return answer('', call('claim_task', { task, revision }, 'claim-' + task));
  };
}
const accepted = (member: string) => answer(member + ' 已认领');
const browserTest = process.argv.includes('--review-workbench');
const scenarios = browserTest ? ['allow', 'addition'] : ['clean', 'recheck', 'reject', 'stop'];
for (const scenario of scenarios)
  test('G01–G06 两轮删除功能，工作树交接、实际测试、审批重启与显式写文件 ' + scenario, async (t) => {
    const dirty = scenario === 'recheck';
    const addition = scenario === 'addition';
    const flagged = ['allow', 'reject', 'stop'].includes(scenario);
    const ids = addition ? ['R1'] : ['R1', 'R2', 'R3'];
    const workbench = browserTest ? await import('../e2e/review-live') : undefined;
    let release!: () => void,
      h1 = '';
    const gate = new Promise<void>((yes) => (release = yes));
    const timer = setTimeout(release, 12000);
    t.after(() => clearTimeout(timer));
    const steps = new Map<string, number>();
    let aWorkStarted = false;
    // 协调与工作调用按成员/阶段识别；多成员并发时请求可交错到达。
    const team = async (r: Request): Promise<Reply> => {
      const history = JSON.stringify(r.messages);
      const last = r.messages.at(-1)?.content[0];
      if (history.lastIndexOf('这是协调调用') > history.lastIndexOf('按已认领任务执行')) {
        if (history.includes('C 请认领任务 C')) {
          assert.match(history, /接口说明/);
          return last?.type === 'tool-result'
            ? answer('C 已认领')
            : answer('', call('claim_task', { task: 'C', revision: 1 }, 'claim-C'));
        }
        const name = (['A', 'B'] as const).find((item) => history.includes(item + ' 任务就绪'))!;
        assert.ok(name, history);
        return last?.type === 'tool-result'
          ? answer(name + ' 已认领')
          : answer('', call('claim_task', { task: name, revision: 1 }, 'claim-' + name));
      }
      const id = (['A', 'B', 'C'] as const).find((name) => history.includes('实现' + name))!;
      assert.ok(id);
      const step = steps.get(id) ?? 0;
      steps.set(id, step + 1);
      if (id === 'A') {
        if (!step) {
          aWorkStarted = true;
          await gate;
          return submit('A');
        }
        assert.match(history, /请保留列表/);
        return answer('完成A');
      }
      if (id === 'B') {
        if (!step) return answer('', call('list_agents'));
        if (step === 1) {
          const members = result(r).members;
          const to = (name: string) => members.find((m: { name: string }) => m.name === name).id;
          return answer(
            '',
            call('send_message', { to: to('A'), body: '删除接口失败时返回错误文本，请保留列表' }, 'notify-a'),
            call('send_message', { to: to('C'), body: '接口说明', wake: false }, 'notify-c'),
            call('send_message', { to: to('C'), body: 'C 请认领任务 C' }, 'notify-c-wake'),
          );
        }
        if (step === 2) return submit('B');
        if (step === 3) return answer('完成B');
      }
      if (id === 'C') {
        if (!step) {
          assert.match(history, /接口说明/);
          assert.ok(aWorkStarted, 'C 接管提交时 A 应仍在执行');
          release();
          return answer('', call('read_file', { path: 'api.cjs' }));
        }
        if (step === 1) {
          assert.match(history, /function remove/);
          return submit('C');
        }
        if (step === 2) return answer('完成C');
      }
      throw Error('未知成员步骤 ' + id + ':' + step);
    };
    const env = environment(t, [
      answer('', clarify(false, ['顺序'])),
      answer(
        '',
        call('ask_user', { questions: [{ type: 'text', question: '取消后是否需要保留原列表顺序？' }] }),
      ),
      answer(
        '',
        clarify(),
        call('create_topic', { title: '确认与失败提示' }),
        call('create_participant', { role: '前端' }, 'front'),
        call('create_participant', { role: '数据维护' }, 'data'),
        selection(),
      ),
      answer('确认后删除'),
      answer('', secondSelection()),
      answer('失败保留列表'),
      answer('', closeTopic(), call('finish_discussion', { summary: '删除' })),
      answer(requirement),
      (r) => {
        assert.ok(JSON.stringify(r.messages).includes(JSON.stringify(requirement).slice(1, -1)));
        return answer(design);
      },
      plan(['A', 'B', 'C']),
      answer('初版'),
      wake('A', 'B'),
      answer('已通知'),
      ...Array(15).fill(team),
      ...verify(false),
      ...(dirty ? verify(false).slice(1) : []),
      (r: Request) => {
        const block = r.messages.at(-1)!.content[0];
        assert.ok(block.type === 'text');
        assert.ok((addition || block.text.includes('快速双击')) && block.text.includes('防重复提交'));
        assert.doesNotMatch(JSON.stringify(r.messages), /建议-[23]/);
        h1 = JSON.parse(block.text.split('\n').at(-1)!.replace('当前草稿与可复用候选 ', '')).candidate.sha;
        return plan(['D2'], h1, ids);
      },
      answer('修订'),
      wake('D2'),
      answer('已通知'),
      claim('D2', 'D2'),
      accepted('D2'),
      flagged
        ? answer(
            '',
            call('write_file', {
              path: 'guard.cjs',
              content:
                files.D2[1] +
                (scenario === 'stop' ? '\n// guard'.repeat(119) : '') +
                '\nconst unrelatedTheme = "purple";',
            }),
            call('submit_task_result', { files: ['guard.cjs'] }),
          )
        : submit('D2'),
      answer('修复完成'),
      (r: Request) => {
        const input = JSON.parse(prompt(r));
        assert.deepEqual(
          input.scope.tasks.map((x: { id: string }) => x.id),
          ids,
        );
        assert.equal(input.scope.sha, h1);
        assert.equal(r.tools?.length ?? 0, 0);
        assert.equal(input.changes.length, scenario === 'stop' ? 120 : flagged ? 2 : 1);
        assert.match(input.changes[0].text, /pending/);
        const audit: unknown[] = [{ index: 0, revisionId: 'R1' }];
        if (scenario === 'stop')
          return answer(
            JSON.stringify(input.changes.map((_: unknown, index: number) => ({ index, revisionId: 'R1' }))),
          );
        if (flagged) {
          assert.match(input.changes[1].text, /unrelatedTheme/);
          audit.push({ index: 1, reason: '主题配置与防重复提交无关', impact: '改变界面配色' });
        }
        return answer(JSON.stringify(audit));
      },
      ...(scenario === 'stop'
        ? [
            (r: Request) => {
              const { changes } = JSON.parse(prompt(r));
              assert.equal(changes.length, 1);
              assert.equal(changes[0].line, 121);
              assert.match(changes[0].text, /unrelatedTheme/);
              return answer(
                JSON.stringify([{ index: 0, reason: '主题配置与防重复提交无关', impact: '改变界面配色' }]),
              );
            },
          ]
        : []),
      ...verify(true, ids),
    ]);
    const { dir, requests } = env;
    let s = env.s;
    t.after(() => s.close());
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    appendFileSync(join(dir, '.git/info/exclude'), '\n/.weave/\n');
    writeFileSync(join(dir, 'index.html'), '<button>删除</button>');
    git('add', 'index.html');
    git('commit', '-m', 'notes');
    const h0 = git('rev-parse', 'HEAD');
    const project = s.projects.create({ name: '笔记', path: dir, templateId: 'software-development' });
    const workflow = project.workflows[0];
    assert.equal(
      workflow.value.graph.nodes.find((n) => n.id === 'brief')!.config.value,
      '为笔记应用增加删除功能，误点时能取消。',
    );
    if (dirty) {
      mkdirSync(join(dir, 'docs'));
      const graph = workflow.value.graph;
      for (const id of ['requirement', 'design']) {
        graph.nodes.push({
          id,
          type: 'tool',
          config: {
            name: 'write_file',
            params: { path: { source: 'literal', value: 'docs/' + id + '.md' }, content: { source: 'edge' } },
          },
        });
        graph.edges.push(
          { id: 'save-' + id, kind: 'data', from: ['analysis', id], to: [id, 'content'] },
          { id: 'before-' + id, kind: 'control', from: id, to: 'execution' },
        );
      }
      s.projects.updateWorkflow(project.id, workflow.id, {
        value: workflow.value,
        expectedVersion: workflow.version,
      });
    }
    const { runId } = await s.startProject(project.id, { workflowId: workflow.id });
    const snap = () => s.snapshot(runId);
    async function pending(kind?: string) {
      await s.idle();
      const v = snap();
      assert.equal(v.status, 'waiting', v.reason + ' ' + requests.length);
      const rows = v.interactions.filter((x) => x.status === 'Pending');
      assert.equal(rows.length, 1);
      if (kind) assert.equal(rows[0].kind, kind);
      return rows[0];
    }
    reply(s, await pending(), '保留，无需刷新。');
    const first = await pending('team_plan');
    const board = snap().boards![0];
    assert.equal(board.teams.length, 0);
    assert.equal(board.plans[0].members.length, 3);
    reply(s, first, '批准');
    if (dirty) reply(s, await pending('baseline'), '仅使用已提交的 HEAD');
    {
      const q = await pending('shell_approval');
      s.answer(q.id, q.revision, {}, false, 'approve');
    }
    if (dirty) {
      const firstReport = await pending('review_confirmation');
      const original = firstReport.details as import('@weave/tool').ReviewDetails;
      s.answer(firstReport.id,firstReport.revision,{[firstReport.questions[0].id]:{text:JSON.stringify({
        binding:original.binding, requestId:'recheck', action:'recheck', reason:'重新运行验证',
      })}});
      const q = await pending('shell_approval');
      s.answer(q.id,q.revision,{},false,'approve');
      const again = await pending('review_confirmation');
      const next = again.details as import('@weave/tool').ReviewDetails;
      assert.notEqual(again.id,firstReport.id);
      assert.equal(next.binding.candidateSha,original.binding.candidateSha);
      assert.equal(next.used,0);
    }
    const confirmation = await pending('review_confirmation');
    const { binding, issues } = confirmation.details as import('@weave/tool').ReviewDetails;
    assert.equal(issues.length, 4);
    assert.equal(snap().boards![0].teams.length, 1);
    if (workbench) {
      await workbench.reviewLive(s, project.id, runId, 'submit', addition);
    } else {
      const payload = { binding, requestId: 'example', action: 'revise',
        decisions: issues.map((i,index) => ({ issueId: i.id, action: ['fix','fix','defer','accept_risk'][index], reason: '保留' })),
        additions: [{ text: '防重复提交' }], generalInstruction: '保持现有架构' };
      const send = (data: unknown) => ({ [confirmation.questions[0].id]: { text: JSON.stringify(data) } });
      const saved = s.answer(confirmation.id, confirmation.revision, send(payload), true);
      await s.close();
      s = env.create();
      s.recover();
      const restored = await pending('review_confirmation');
      assert.deepEqual(restored.draft, saved.draft);
      assert.throws(() => s.answer(saved.id, saved.revision, send({ ...payload, decisions: [] })));
      assert.throws(() => s.answer(saved.id, saved.revision, send({ ...payload, binding: {...binding,candidateSha:'invalid'} })));
      assert.throws(() => s.answer(saved.id, saved.revision, send({ ...payload, decisions: issues.map(() => payload.decisions[0]) })));
      assert.throws(() => s.answer(saved.id, saved.revision, send({ ...payload, additions:[{text:' '}] })));
      const receipt = s.answer(saved.id, saved.revision, send(payload));
      assert.deepEqual(s.answer(saved.id, saved.revision, send(payload)), receipt);
      assert.throws(() => s.answer(saved.id, saved.revision, send({ ...payload, additions: [] })));
    }
    const second = await pending('team_plan');
    assert.deepEqual(snap().deliveries, []);
    assert.equal(snap().boards![0].teams.length, 1);
    await s.close();
    s = env.create();
    s.recover();
    assert.equal((await pending('team_plan')).id, second.id);
    assert.throws(() => reply(s, first, '批准'));
    reply(s, second, '批准');
    const check = await pending('revision_scope');
    const report = check.details as { findings: { path: string; line: number; reason: string }[]; warning?: string };
    assert.equal(report.warning, undefined);
    assert.equal(report.findings.length, flagged ? 1 : 0);
    if (flagged) {
      assert.equal(report.findings[0].path, 'guard.cjs');
      assert.equal(report.findings[0].line, scenario === 'stop' ? 121 : 2);
      assert.match(report.findings[0].reason, /主题配置/);
    }
    const calls = requests.length;
    await s.close();
    s = env.create();
    s.recover();
    const resumed = await pending('revision_scope');
    assert.equal(resumed.id, check.id);
    assert.deepEqual(resumed.details, check.details);
    assert.equal(requests.length, calls);
    if (scenario === 'reject' || scenario === 'stop') {
      reply(s, resumed, scenario === 'reject' ? '要求撤销越界修改' : '终止');
      await s.idle();
      assert.equal(snap().status, scenario === 'reject' ? 'blocked' : 'cancelled');
      assert.deepEqual(snap().deliveries, []);
      assert.equal(requests.length, calls);
      return;
    }
    if (workbench) await workbench.reviewLive(s, project.id, runId, 'scope', addition);
    else reply(s, resumed, '确认范围');
    {
      const q = await pending('shell_approval');
      s.answer(q.id, q.revision, {}, false, 'approve');
    }
    await s.idle();
    const v = snap();
    assert.equal(v.status, 'completed', v.reason + ' ' + requests.length);
    assert.deepEqual(v.output, { result: summary + '\n\n' + passed });
    assert.equal(v.deliveries?.length, 1);
    const h2 = v.deliveries![0].sha;
    assert.equal(git('rev-parse', h2 + '^'), h1);
    assert.equal(git('rev-parse', 'HEAD'), h0);
    const b = v.boards![0];
    assert.notEqual(b.instance, board.instance);
    assert.equal(b.teams.length, 2);
    assert.deepEqual(
      b.teams.map((team) => team.members.length),
      [3, 1],
    );
    const boardTeam = b.teams[0];
    // 2 条编排器认领通知 + 3 条成员显式消息；任务完成不再自动向编排器回报。
    assert.equal(boardTeam.messages.length, 5);
    assert.equal(boardTeam.messages.filter((m) => m.to === board.instance).length, 0);
    const memberMessages = boardTeam.messages.filter((m) => m.from !== board.instance);
    assert.equal(memberMessages.length, 3);
    assert.ok(memberMessages.every((m) => m.delivered));
    assert.equal(new Set(boardTeam.messages.map((m) => m.id)).size, 5);
    const [a, api, c] = boardTeam.tasks.map((t) => t.sha!);
    assert.equal(git('rev-parse', c + '^'), api);
    assert.equal(git('rev-parse', a + '^'), h0);
    for (const sha of [a, c]) git('merge-base', '--is-ancestor', sha, h1);
    assert.equal(b.trees.filter((t) => t.version === 1).length, 2);
    assert.ok(b.trees.every((t) => t.removed && !t.writer));
    assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
    const analysis = v.graph.slots.find((x) => x.node === 'analysis')!;
    assert.equal(analysis.output?.requirement, requirement);
    assert.equal(analysis.child?.slots.find((x) => x.node === 'chat')?.output?.text, requirement);
    const frame = v.graph.slots.find((x) => x.node === 'execution')!.child!;
    const slots = [...frame.history, ...frame.slots];
    for (const id of ['lead', 'reviewer'])
      assert.deepEqual(
        slots.filter((x) => x.node === id).map((x) => x.input?.design),
        dirty && id === 'reviewer' ? [design,design,design] : [design, design],
      );
    assert.deepEqual(JSON.parse(String(frame.slots.find((x) => x.node === 'lead')?.input?.feedback)), JSON.parse(JSON.stringify(b.reviews!.at(-2)!.scope)));
    assert.equal(b.reviews!.at(-1)!.checks?.length, ids.length);
    assert.deepEqual(b.teams[1].tasks[0].revisionIds, ids);
    assert.doesNotMatch(JSON.stringify([b.reviews!.at(-2)!.scope, b.teams[1].messages]), /建议-[23]|撤销批注/);
    if (workbench) await workbench.reviewLive(s, project.id, runId, 'history', addition);
    assert.equal(slots.filter((x) => x.node === 'concat' && x.status === 'completed').length, 1);
    assert.equal(s.projects.runs(project.id).length, 1);
    assert.ok(!existsSync(join(dir, 'task.md')));
    if (dirty)
      for (const [id, value] of Object.entries({ requirement, design }))
        assert.equal(readFileSync(join(dir, 'docs', id + '.md'), 'utf8'), value);
    const details = await s.repositories.overview(runId);
    const input = {
      confirmed: true,
      expectedBranch: details.currentBranch,
      expectedHead: h0,
      expectedVersion: details.version,
      reviewedSha: h2,
    };
    const apply = () =>
      s.repositories.apply(runId, input, {
        subject: 'test',
        command: 'apply',
        target: runId,
        key: 'apply-' + runId,
        body: input,
      });
    if (dirty) await assert.rejects(apply(), /DIRTY_WORKTREE/);
    else {
      await apply();
      await apply();
    }
    assert.equal(git('rev-parse', 'HEAD'), dirty ? h0 : h2);
    for (const name of ['lead', 'reviewer', 'decision'])
      assert.equal(slots.filter((x) => x.node === name).length, dirty && name !== 'lead' ? 3 : 2);
    const events = s.db.events(runId, 0, v.lastEventSeq, v.lastEventSeq);
    const keyEvents = events.filter((e) =>
      ['team.activated', 'judge.replied', 'delivery.changed', 'worktree.cleanup', 'run.completed'].includes(
        e.type,
      ),
    );
    for (const type of ['team.activated', 'judge.replied'])
      assert.equal(keyEvents.filter((e) => e.type === type).length, dirty && type === 'judge.replied' ? 3 : 2);
    assert.equal(frame.feedbackCounts?.decision, 1);
    assert.equal(analysis.output?.design, design);
    assert.equal(requests.length, dirty ? 54 : 49);
    t.diagnostic(
      JSON.stringify({
        runId,
        lastEventSeq: v.lastEventSeq,
        events: keyEvents.map(({ seq, type }) => [seq, type]),
        h0,
        a,
        api,
        c,
        h1,
        h2,
        removed: b.trees.filter((t) => t.removed).length,
      }),
    );
  });
