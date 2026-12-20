export { Service, type Options } from './service';
export type {
  HostNoticeIntent,
  HostNoticeKind,
  QuitProjectSummary,
  QuitRunSummary,
  QuitSummary,
} from './service';
export { describeError, type ErrorDescription } from './errors';
export type { Command } from './legacy-commands';
export type { Notice, PersistedEvent, RunEventSource } from './events';
export { types, type Extensions } from '@weave/runtime';
export { defaultGrants } from './catalog';
export { LocalState, Projects } from '@weave/projects';
export { LOCAL_FORMAT, PROJECT_FORMAT, RESOURCE_FORMAT, RUN_FORMAT } from './project-types';
export type * from './project-types';
export { diagnostics } from '@weave/log';
export { DEFAULT_MAX_OUTPUT, DEFAULT_MODEL_WINDOW } from '@weave/llm-api';
