import type { AgentDefinition } from '@weave/agent-node';
import { checkValue, type Values } from '@weave/workflow';

export type AgentTask = { task: string; values: Values };

/** Build the task text for an agent node from its declared input ports. */
export function agentTask(def: AgentDefinition, input: Values = {}): AgentTask {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_VALUES');
  if (!def.inputs?.length) {
    const raw = input.task;
    const task = raw === undefined || raw === null ? '' : String(raw);
    if (!task.trim()) throw Error('MISSING_REQUIRED_INPUT task');
    return { task, values: { task } };
  }
  const values: Values = {};
  for (const field of def.inputs) {
    const raw = Object.hasOwn(input, field.name) ? input[field.name] : undefined;
    let value: unknown;
    if (raw === undefined || raw === null || raw === '') {
      if (field.defaultValue !== undefined) value = structuredClone(field.defaultValue);
      else if (field.required !== false) throw Error('MISSING_REQUIRED_INPUT ' + field.name);
      else continue;
    } else value = raw;
    checkValue(field.name, field.type, value);
    values[field.name] = value;
  }
  let task: string;
  if (typeof values.task === 'string') {
    const rest = Object.fromEntries(Object.entries(values).filter(([key]) => key !== 'task'));
    const extra = Object.keys(rest).length ? '附加输入：\n' + JSON.stringify(rest, null, 2) : '';
    task = [values.task, extra].filter((part) => part !== '').join('\n\n');
  } else {
    task = JSON.stringify(values, null, 2);
  }
  return { task, values };
}
