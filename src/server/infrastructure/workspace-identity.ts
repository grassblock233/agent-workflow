import {accessSync, constants, realpathSync, statSync} from 'node:fs';
import {insist} from '../runs/types.ts';

export type WorkspaceIdentity = {root: string; dev: string; ino: string};

export function bindableDirectory(path: string): WorkspaceIdentity {
  const root = realpathSync(path);
  insist(statSync(root).isDirectory(), '请选择目录');
  accessSync(root, constants.W_OK);
  const stat = statSync(root, {bigint: true});
  return {root, dev: String(stat.dev), ino: String(stat.ino)};
}

export function checkDirectoryIdentity(w: WorkspaceIdentity) {
  const stat = statSync(w.root, {bigint: true});
  insist(realpathSync(w.root) === w.root && String(stat.dev) === w.dev && String(stat.ino) === w.ino, '工作区路径或目录身份已改变', 409);
  return w.root;
}

export function checkDirectoryAccess(path: string) {
  accessSync(path, constants.R_OK | constants.W_OK);
}
