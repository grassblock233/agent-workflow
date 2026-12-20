// Runs only in a disposable child process. Stop after Git succeeds and before SQLite commits.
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
  answer(
    '',
    call('write_file', { path: 'B.txt', content: '接口正文' }),
    call('submit_task_result', { files: ['B.txt'] }),
  ),
  answer('完成B'),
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
  if (write.type === 'operation.confirmed') {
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
const { runId } = await s.start({ workspaceId, workflowId });
await s.idle();
throw Error('未到达中断点 ' + JSON.stringify(s.snapshot(runId).reason));
