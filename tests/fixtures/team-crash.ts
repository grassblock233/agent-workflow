// Runs only in a disposable child process. Stop on either side of a durable checkpoint.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Service } from '@weave/core';
import { answer, call, scripted } from './model';

const [root, workspaceId, workflowId, stop] = process.argv.slice(2);
const tree = stop === 'merge' ? 'target' : 'shared';
const task = (id: string, tree: string, depends: string[]) =>
  call(
    'create_task',
    {
      id,
      tree,
      depends,
      member: id,
      title: id,
      description: '实现' + id,
      target: '保存',
      verification: '检查',
    },
    'task' + id,
  );
const { client } = scripted(
  answer(
    '',
    ...['B', 'C'].map((name) => call('create_agent', { name, template: 'executor' }, 'member' + name)),
    task('B', 'shared', []),
    task('C', tree, ['B']),
    call('finalize_plan'),
  ),
  answer('计划'),
  ...(stop === 'inbox' ? [answer('', call('list_agents'))] : []),
  ...(stop === 'inbox'
    ? [
        (r: import('@weave/llm-api').Request) => {
          const block = r.messages.at(-1)?.content[0];
          if (block?.type !== 'tool-result') throw Error('missing members');
          return answer(
            '',
            call('send_message', {
              to: JSON.parse(block.content).members[1].id,
              body: '移交说明',
              wake: false,
            }),
          );
        },
      ]
    : []),
  answer(
    '',
    call('write_file', { path: 'B.txt', content: '接口正文' }),
    call('submit_task_result', { files: ['B.txt'] }),
  ),
  answer('完成B'),
  answer('', call('submit_task_result', { files: [] })),
  answer('完成C'),
  answer('{"result":false}'),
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
    operations: Record<string, { kind: string; status: string; intent: { step?: string } }>;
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
      s.snapshot(e.runId).boards?.[0].teams[0].messages.some((m) => m.body === '移交说明' && m.delivered));
  if (hit) {
    writeFileSync(join(root, 'checkpoint.json'), JSON.stringify({ runId: e.runId, seq: e.seq }));
    process.exit(73);
  }
};
const { runId } = await s.start({ workspaceId, workflowId });
await s.idle();
throw Error('未到达中断点 ' + JSON.stringify(s.snapshot(runId).reason));
