import type {AnswerDraft, ChoiceAnswer, ChoiceQuestion} from '../../shared/conversation.ts';
import type {Json} from '../workflow/graph.ts';
import type {Diagram, Run, SpecRef} from './types.ts';
import type {ReplyParser} from './reply-contract.ts';
import type {RunLogDetails} from './log-types.ts';

export type EffectDoneDetails<T> = (result: T) => RunLogDetails | undefined;

export type ToolScope = {cwd: string; write: boolean; conflicts?: string[]};
export type ExecutionModelStage = 'plan' | 'execute' | 'resolve' | 'summary' | 'inspection';

export type RunQuestion = {
  id: string;
  runId: string;
  kind: 'business' | 'tool_approval';
  question: string;
  items?: ChoiceQuestion[];
  draft?: AnswerDraft;
  responses?: ChoiceAnswer[];
  answer?: Json;
  agentId?: string;
  taskId?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  callId?: string;
  url?: string;
  path?: string;
  requestedScope?: string;
  purpose?: 'analysis-revision';
};

export interface WorkflowContext {
  readonly id: string;
  readonly root: string;
  readonly r: Run;
  readonly template: Diagram;
  stage(key: string, phase: string, round: number): void;
  update(fn: (run: Run) => void): void;
  value<T>(key: string): T | undefined;
  keep<T>(key: string, value: T): T;
  effect<T>(key: string, fn: () => T | Promise<T>, doneDetails?: EffectDoneDetails<T>): Promise<T>;
  ask(key: string, question: Omit<RunQuestion, 'id' | 'runId' | 'answer'>): Json;
  pending(key: string): RunQuestion | undefined;
  model<T>(key: string, id: string, contract: string, input: unknown, scope: ToolScope | undefined,
    stage: ExecutionModelStage | undefined, parse: ReplyParser<T>, textKey?: 'text' | 'summary'): Promise<T>;
  publicAnswers(): {question: string; answer?: Json}[];
  publishSpec(draft: string): SpecRef;
  handoff(): void;
  executionSpec(): string;
  executionBaseline(): {branch: string; head: string};
  preparedChecks(): string[] | undefined;
  recordRoundTasks(round: number, tasks: string[]): void;
  recordDelivery(key: string, commit: string): void;
}
