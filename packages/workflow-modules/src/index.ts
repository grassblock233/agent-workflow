import { groupChat } from './group-chat';
import type { ModuleRuntime } from './shared';
export function modules(rt?: ModuleRuntime) {
  return { 'group-chat': groupChat(rt) };
}
export { executeTeam, exitTeams } from './team/execute';
export type { ExecutionBoard } from './team/plan';
export { reviewDefinition, stage as executionStage, verifyDecision } from './team/stages';
export { endBoard } from './team/lifecycle';
export { userMessage } from './team/board';
