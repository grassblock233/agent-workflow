export { TerminalManager, type TerminalManagerOptions, type TerminalWatch } from './manager';
export {
  IncrementalDecoder,
  createTerminalSpawner,
  defaultShell,
  terminalEnv,
  type ShellSpec,
  type TerminalChild,
  type TerminalExitInfo,
  type TerminalSpawnSpec,
  type TerminalSpawner,
} from './host';
export { terminalError, type TerminalError } from './errors';
export type * from './types';
