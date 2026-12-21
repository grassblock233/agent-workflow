// Runs only in a disposable child process. Stop on either side of a durable checkpoint.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Service } from '@weave/core';
import type { Reply, Request } from '@weave/llm-api';
import { answer, call, scripted } from './model';

const [root, workspaceId, workflowId, stop] = process.argv.slice(2);
const tree = stop === 'merge' ? 'target' : 'shared';
const HANDOFF = '移交说明';
const task = (id: string, treeId: string, depends: string[]) =>
  call(
    'create_task',
    {
      id,
      tree: treeId,
      depends,
      member: id,
      title: id,
      description: '实现' + id,
      target: '保存',
      verification: '检查',
    },
    'task' + id,
  );
const steps = new Map<string, number>();
function settle(r: Request, reason: RegExp) {
  const block = r.messages.at(-1)?.content[0];
  if (block?.type !== 'text') throw Error('missing consult');
  if (!reason.test(block.text)) throw Error('unexpected consult ' + block.text.slice(0, 80));
  return JSON.parse(block.text.split('\n').at(-1)!) as {
    members: { name: string; id: string }[];
  };
}
// 按请求内容识别 plan/consult/协调/工作/判断调用，避免并发与恢复后的脚本次序错位。
const team = async (r: Request): Promise<Reply> => {
  const last = r.messages.at(-1)?.content[0];
  const history = JSON.stringify(r.messages);
  if (history.includes('你是工作流判断器')) return answer('{"result":false}');
  if (last?.type === 'text' && last.text.startsWith('仅总结任务')) return answer('总结');
  if (last?.type === 'text' && last.text.includes('团队已激活')) {
    const data = settle(r, /团队已激活/);
    const b = data.members.find((member) => member.name === 'B')!;
    return answer('', call('send_message', { to: b.id, body: 'B 任务就绪，请认领' }, 'notify-B'));
  }
  if (last?.type === 'text' && last.text.startsWith('存在就绪任务待认领')) {
    const data = settle(r, /存在就绪任务待认领/);
    const c = data.members.find((member) => member.name === 'C')!;
    return answer('', call('send_message', { to: c.id, body: 'C 任务就绪，请认领' }, 'notify-C'));
  }
  if (last?.type === 'text' && last.text.startsWith('所有成员都在等待消息')) {
    const data = settle(r, /所有成员都在等待消息/);
    const c = data.members.find((member) => member.name === 'C')!;
    return answer('', call('send_message', { to: c.id, body: HANDOFF }, 'handoff-C'));
  }
  if (last?.type === 'tool-result' && history.includes('通过 send_message 直接答复成员'))
    return answer('已协调');
  if (history.lastIndexOf('这是协调调用') > history.lastIndexOf('按已认领任务执行')) {
    if (history.includes('C 任务就绪')) {
      return last?.type === 'tool-result'
        ? answer('C 已认领')
        : answer('', call('claim_task', { task: 'C', revision: 1 }, 'claim-C'));
    }
    return last?.type === 'tool-result'
      ? answer('B 已认领')
      : answer('', call('claim_task', { task: 'B', revision: 1 }, 'claim-B'));
  }
  const id = history.includes('实现C') ? 'C' : 'B';
  const step = steps.get(id) ?? 0;
  steps.set(id, step + 1);
  if (id === 'B') {
    if (!step)
      return answer(
        '',
        call('write_file', { path: 'B.txt', content: '接口正文' }),
        call('submit_task_result', { files: ['B.txt'] }),
      );
    if (step === 1) return answer('完成B');
  }
  if (id === 'C') {
    if (!step) {
      if (stop === 'inbox') return answer('', call('wait_agent'));
      return answer('', call('submit_task_result', { files: [] }));
    }
    if (step === 1) return answer('完成C');
  }
  throw Error('UNKNOWN_STEP ' + id + ':' + step);
};
const { client } = scripted(
  answer(
    '',
    ...['B', 'C'].map((name) => call('create_agent', { name, template: 'executor' }, 'member' + name)),
    task('B', 'shared', []),
    task('C', tree, ['B']),
    call('finalize_plan'),
  ),
  answer('计划'),
  ...Array(30).fill(team),
);
const s = new Service({
  filename: join(root, 'db'),
  worktrees: join(root, 'worktrees'),
  templates: resolve('templates'),
  client: (m) => ({ ...client, model: m }),
});
const save = s.db.save.bind(s.db);
s.db.save = (write) => {
  const job = write.snapshot as {
    operations: Record<string, { kind: string; status: string; cwd?: string; intent: { step?: string } }>;
  };
  if (stop === 'file' && write.type === 'tool.checkpoint') {
    const op = Object.values(job.operations).find((o) => o.kind === 'files' && o.status === 'confirmed');
    if (op) {
      writeFileSync(join(root, 'checkpoint.json'), JSON.stringify({ runId: write.id, op }));
      process.exit(73);
    }
  }
  if (write.type === 'operation.confirmed' && ['commit', 'merge', 'changed'].includes(stop)) {
    const op = Object.values(job.operations).find(
      (o) =>
        o.kind === 'git' &&
        o.status === 'confirmed' &&
        (stop === 'merge' ? String(o.intent.step).startsWith('merge-') : o.intent.step === 'commit'),
    );
    if (op) {
      writeFileSync(join(root, 'checkpoint.json'), JSON.stringify({ runId: write.id, op }));
      process.exit(73);
    }
  }
  return save(write);
};
let assignments = 0;
s.events.publish = (e) => {
  if (!('seq' in e)) return;
  const assigned = e.type === 'worktree.assigned' && ++assignments === 2;
  const hit =
    (stop === 'handoff' && assigned) ||
    (stop === 'judge' && e.type === 'judge.replied') ||
    (stop === 'transition' &&
      e.type === 'node.completed' &&
      s.snapshot(e.runId).graph.feedbackCounts?.judge === 1) ||
    (stop === 'inbox' &&
      assignments === 2 &&
      s.snapshot(e.runId).boards?.[0].teams[0].messages.some(
        (m) => m.body === HANDOFF && m.delivered,
      ));
  if (hit) {
    writeFileSync(join(root, 'checkpoint.json'), JSON.stringify({ runId: e.runId, seq: e.seq }));
    process.exit(73);
  }
};
const { runId } = await s.start({ workspaceId, workflowId });
await s.idle();
throw Error('未到达中断点 ' + JSON.stringify(s.snapshot(runId).reason));
