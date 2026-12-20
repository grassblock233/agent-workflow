// Stop after the local Git mutation, before the durable reply and HTTP response.
import { join, resolve } from 'node:path';
import { Service } from '@weave/core';

const [root, workspaceId, serialized] = process.argv.slice(2);
const body = JSON.parse(serialized);
const s = new Service({
  filename: join(root, 'db'),
  worktrees: join(root, 'worktrees'),
  templates: resolve('templates'),
});
const publish = s.db.publish.bind(s.db);
s.db.publish = (collection, id, expected, value, deleted) => {
  if (collection === 'repository-commands' && value && typeof value === 'object' && 'result' in value)
    process.exit(73);
  return publish(collection, id, expected, value, deleted);
};
await s.repositories.initialize(workspaceId, body.expectedVersion, body.kind, body.confirmation, {
  subject: 'local',
  command: 'POST workspace/git',
  target: workspaceId,
  key: body.kind,
  body,
});
throw Error('未到达 Git 回执保存点');
