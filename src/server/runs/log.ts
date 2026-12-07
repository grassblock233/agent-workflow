import type { LogEntry, RunLogDetails, RunStatus } from './log-types.ts';
import type { RunSnapshot } from '../workflow/index.ts';
import type { Records } from '../infrastructure/storage.ts';
import type { Run } from './types.ts';

export type LogFields = Omit<LogEntry, 'id' | 'time' | 'phase' | 'round'>;

export const statusTitle: Record<RunStatus, string> = {
  running: '运行继续', waiting: '运行等待处理', completed: '运行结束',
  cancelled: '运行已取消', interrupted: '运行中断', failed: '运行失败'
};

export function appendLog(db: Records, run: Run, key: string, fields: LogFields, details?: RunLogDetails) {
  db.log(run.id, key, {...fields, phase: run.phase, round: run.round}, details);
}

export function saveHost(db: Records, snapshot: RunSnapshot, tools?: ReadonlyMap<string, RunLogDetails>) {
  if (!snapshot.toolResults.length) {
    db.put('host', snapshot.id, snapshot);
    return;
  }
  const slash = snapshot.id.indexOf('/');
  const run = db.get<Run>('run', snapshot.id.slice(0, slash));
  const step = snapshot.id.slice(slash + 1);
  const instance = db.get<{agentId: string; role: string; task: string}>('instance', snapshot.id);
  const previous = db.get<RunSnapshot>('host', snapshot.id);
  const identity = (item: RunSnapshot['toolResults'][number]) => JSON.stringify([item.invocationId, item.call.id]);
  const seen = new Set(previous?.toolResults.map(identity));
  const answered = new Set(previous?.questions.filter(q => q.answer !== undefined).map(q => q.id));
  const questions = new Map(snapshot.questions.map(q => [q.id, q]));
  db.transaction(() => {
    db.put('host', snapshot.id, snapshot);
    if (!run || !instance) return;
    const {agentId, role, task} = instance;
    for (const item of snapshot.toolResults) {
      const key = identity(item), tool = item.call.function.name, callId = item.call.id;
      const data = {kind: 'tool' as const, step, agentId, role, task, tool, callId};
      const question = 'questionId' in item ? questions.get(item.questionId) : undefined;
      const questionId = 'questionId' in item ? `${snapshot.id}/${item.questionId}` : undefined;
      if (!seen.has(key)) {
        appendLog(db, run, `tool:start:${step}:${key}`, {
          ...data, questionId, state: 'started', title: `调用 ${tool}`
        }, {skip: !!question?.external});
      }
      const result = 'result' in item ? item.result : question?.answer;
      if (result === undefined || (question ? answered.has(question.id) : seen.has(key))) continue;
      const fields = result && typeof result === 'object' && !Array.isArray(result) ? result : undefined;
      const failed = fields?.ok === false;
      const code = fields?.code;
      const detail = typeof fields?.error === 'string' ? fields.error.slice(0, 2000) : undefined;
      appendLog(db, run, `tool:result:${step}:${key}`, {
        ...data, questionId, state: failed ? 'failed' : 'done',
        title: `${tool} ${failed ? '未成功' : '已完成'}`, detail,
        exitCode: typeof code === 'number' || code === null ? code : undefined
      }, {...(question && tools?.get(question.id)), result});
    }
  });
}

const analysisActions: Record<string, string> = {
  clarify: '整理需求与澄清问题', agenda: '拟定议程并安排讨论角色', select: '安排发言顺序',
  decide: '判断分歧是否收敛', summary: '记录用户裁决', draft: '起草正式规格', verdict: '给出规格审查结论'
};

export function nodeAction(run: Run, step: string, agentId: string) {
  if (run.kind === 'analysis') {
    const parts = step.split('/');
    return (parts.length === 2 ? analysisActions[parts[0]] :
      parts.length === 5 && parts[4] === agentId ? '就议题发言' : analysisActions[parts.at(-1)!]) ?? '处理需求任务';
  }
  const kind = run.graph.nodes.find(node => node.agentId === agentId)?.kind;
  switch (kind) {
    case 'planner': return '编排执行任务';
    case 'merge': return step.endsWith('/resolve') ? '解决合并冲突' : '汇总任务与验收条件';
    case 'review': return '独立审查代码与验收证据';
    default: return '执行分配的任务';
  }
}
