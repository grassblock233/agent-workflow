import type { Request, Reply } from '@weave/llm-api';
import { answer, call } from './model';
import { taskData } from './business';
export function material(r: Request) {
  const m = r.messages.find((x) => x.role === 'user' && x.content[0].text.startsWith('{'));
  if (!m || m.role !== 'user') throw Error('MISSING_TASK');
  return JSON.parse(m.content[0].text);
}
export function executionModel(
  opts: {
    reject?: number;
    block?: number;
    delay?: boolean;
    one?: boolean;
    stale?: boolean;
    soft?: number;
    failCheck?: number;
    pendingCheck?: number;
    askPlan?: boolean;
  } = {},
) {
  const failures: string[] = [];
  const visits: string[] = [];
  let softLeft = opts.soft ?? 0;
  let softAwaiting = false;
  let softRefs: string[] = [];
  let failCheckLeft = opts.failCheck ?? 0;
  let planAsked = false;
  let planFinalized = false;
  function send(r: Request): Reply {
    const input = material(r);
    const tool = (name: string) => r.tools!.some((t) => t.name === name);
    const previous = r.messages.at(-1)!;
    const last = previous.role === 'tool' ? previous.content : [];
    for (const item of last) if (item.status === 'error') failures.push(item.content);
    if (tool('finalize_plan')) {
      if (last.length) {
        if (opts.askPlan && planAsked && !planFinalized) {
          planFinalized = true;
          return answer('', call('finalize_plan'));
        }
        return answer('计划完成');
      }
      visits.push('plan-' + input.version);
      if (input.draft.length)
        return answer(
          '',
          call('update_task', { id: 'T1', description: '修订保存逻辑' }),
          call('finalize_plan'),
        );
      if (opts.askPlan && !planAsked) {
        planAsked = true;
        return answer(
          '',
          call('create_task', taskData('save.ts'), 'make0'),
          call(
            'ask_plan_question',
            {
              problem: '验收条件冲突：保存逻辑与拒绝全空白要求冲突',
              impact: '无法确定全空白标题的保存结果',
              options: ['按拒绝全空白实现', '修改验收条件'],
            },
            'plan-question',
          ),
        );
      }
      const jobs = [taskData('save.ts')];
      if (!opts.one) jobs.push(taskData('guide.md'), taskData('test.ts', ['T1', 'T2']));
      return answer('', ...jobs.map((t, i) => call('create_task', t, 'make' + i)), call('finalize_plan'));
    }
    const review = tool('submit_review');
    if (tool('submit_integration'))
      return last.length
        ? answer('汇总完成')
        : answer('', call('submit_integration', { summary: '已合并', files: [], evidenceRefs: [] }));
    if (!last.length) {
      if (!review) {
        const t = input.task;
        visits.push(t.id);
        if (opts.block && t.id === 'T1') {
          opts.block--;
          return answer(
            '',
            call('report_blocker', {
              affected: [t.id],
              reason: '接口变更',
              evidence: ['接口缺失'],
              progress: '未开始',
            }),
          );
        }
        const path = t.title;
        const content = path === 'save.ts' ? 'export const save = (s: string) => s.trim() || null' : '内容';
        return answer(
          '',
          ...(t.id === 'T3'
            ? [
                call('read_file', { path: 'save.ts' }, 'read-code'),
                call('read_file', { path: 'guide.md' }, 'read-guide'),
              ]
            : []),
          call('write_file', { path, content }),
          call('read_file', { path }),
          call('list_evidence'),
        );
      }
      visits.push('review-' + input.plan.version);
      return answer('', call('read_file', { path: 'save.ts' }), call('list_evidence'));
    }
    if (review && softAwaiting) {
      softAwaiting = false;
      return answer(
        '',
        call('submit_review', {
          checks: [
            {
              criterion: 'AC-1',
              verification: '读取 save.ts 并核对实现',
              expected: '保存时去掉标题首尾空白',
              actual: '已实现',
              passed: true,
              summary: '核验标题',
              evidenceRefs: softRefs,
            },
          ],
          summary: '未能全部通过',
          candidate: input.candidate,
          passed: false,
        }),
      );
    }
    const evidence = last.find((t) => t.callId === 'list_evidence');
    if (!evidence) return answer('结束');
    const refs = JSON.parse(evidence.content).map((x: any) => x.ref);
    softRefs = refs;
    if (review && opts.pendingCheck && opts.pendingCheck-- > 0) {
      return answer(
        '',
        call('submit_review', {
          checks: [
            {
              criterion: 'AC-1',
              verification: '人工确认保存行为',
              expected: '保存时去掉首尾空白',
              actual: '尚待人工确认',
              passed: false,
              pending: true,
              evidenceRefs: refs,
            },
          ],
          summary: '存在待确认项',
          candidate: input.candidate,
          passed: false,
        }),
      );
    }
    let passed = !(review && opts.reject && opts.reject-- > 0);
    let issue: { criterion: string; blocking: boolean; reason: string } | undefined = passed
      ? undefined
      : { criterion: 'AC-1', blocking: true, reason: '遗漏空白' };
    if (review && passed && failCheckLeft > 0) {
      failCheckLeft--;
      passed = false;
    } else if (review && passed && softLeft > 0) {
      softLeft--;
      softAwaiting = true;
      issue = { criterion: 'AC-1', blocking: false, reason: '说明可以更完整' };
    }
    const checks = [
      {
        criterion: 'AC-1',
        verification: '读取 save.ts 并核对实现',
        expected: '保存时去掉标题首尾空白',
        actual: passed ? '已实现' : '未满足',
        passed,
        summary: '核验标题',
        evidenceRefs: refs,
      },
    ];
    if (review) {
      const report = { checks, summary: '验收记录', candidate: input.candidate, passed };
      return answer(
        '',
        ...(issue ? [call('report_issue', issue)] : []),
        ...(opts.stale
          ? [
              call('submit_review', { ...report, candidate: 'old' }, 'stale'),
              call('submit_review', { ...report, checks: [] }, 'missing'),
            ]
          : []),
        call('submit_review', report),
        ...(opts.stale ? [call('report_issue', issue ?? { criterion: 'AC-1', blocking: true, reason: '遗漏空白' }, 'late')] : []),
      );
    }
    return answer('', call('submit_task_result', { files: [input.task.title], checks, summary: '已保存' }));
  }
  return { send, visits, failures };
}
