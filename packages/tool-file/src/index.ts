import { finder } from './find';
import { read } from './read';
import { writes } from './write';
import { type FileAccess } from './paths';
export { canonical, target, digest, type FileAccess } from './paths';

export function createFileTools(
  access: FileAccess,
  mode: 'agent' | 'workflow' = 'agent',
) {
  const reads = { ...access, externalRead: mode === 'agent' };
  return [
    read(reads, mode === 'workflow'),
    finder(reads, 'glob'),
    finder(reads, 'grep'),
    ...writes(access, mode === 'workflow'),
  ];
}

export { fileGuidance } from './guidance';
export { readDefinition } from './read';
export { finderDefinition } from './find';
export { writeDefinition, patchDefinition } from './write';
