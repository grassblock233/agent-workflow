import { useState } from 'react';
import type { Values } from '@weave/contracts';
import { toText } from '../api/index';
import { fieldLabels, taskChanges, type TaskChange, type TaskPlan } from './planDiff';

function display(value: unknown): string {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return '无';
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value.join('、');
  return toText(value);
}

function Comparison({ label, before, after }: { label: string; before: unknown; after: unknown }) {
  return (
    <div className="plan-comparison">
      <strong>{label}</strong>
      <div>
        <small>上一版</small>
        <del>{display(before)}</del>
      </div>
      <div>
        <small>本版</small>
        <ins>{display(after)}</ins>
      </div>
    </div>
  );
}

function memberText(m: Values) {
  return String(m.template) + ' · ' + (m.model || '工程默认模型');
}

function Members({ plan, previous }: { plan: TaskPlan; previous?: TaskPlan }) {
  const old = new Map(previous?.members?.map((m) => [m.name, m]));
  const members = plan.members?.map((member) => {
    const before = old.get(member.name);
    const name = String(member.name);
    old.delete(member.name);
    if (before && (before.model !== member.model || before.template !== member.template)) {
      return (
        <Comparison
          key={name}
          label={'成员 ' + name}
          before={memberText(before)}
          after={memberText(member)}
        />
      );
    }
    return (
      <div key={name}>
        {previous && !before && '新增成员 · '}
        {name} · {memberText(member)}
      </div>
    );
  });
  return (
    <>
      {members}
      {[...old.values()].map((m) => (
        <del key={String(m.name)}>
          移除成员 · {String(m.name)} · {memberText(m)}
        </del>
      ))}
    </>
  );
}

function TaskRow({ row }: { row: TaskChange }) {
  const { task, previous, changed, fields, kind } = row;
  return (
    <details className="plan-task" data-change={kind} open={kind === '修改'}>
      <summary>
        {kind && <b>{kind}</b>}
        {String(task.id)} · {String(task.title)}
        {typeof task.member === 'string' && ' · ' + task.member + ' · ' + task.tree}
        {Array.isArray(task.dependencies) && (
          <small>
            依赖 {display(task.dependencies)}　验收 {display(task.acceptanceCriteria)}
          </small>
        )}
        {changed.length > 0 && <small>更改了{changed.map((k) => fieldLabels[k] ?? k).join('、')}</small>}
      </summary>
      {changed.map((key) => (
        <Comparison key={key} label={fieldLabels[key] ?? key} before={previous?.[key]} after={task[key]} />
      ))}
      {fields
        .filter((k) => k !== 'title' && !changed.includes(k))
        .map((key) => (
          <div key={key} className="plan-field">
            <small>{fieldLabels[key] ?? key}</small>
            {display(task[key])}
          </div>
        ))}
    </details>
  );
}

export default function PlanChanges({ plan, previous }: { plan: TaskPlan; previous?: TaskPlan }) {
  const [onlyChanges, setOnlyChanges] = useState(false);
  const rows = taskChanges(plan.tasks, previous?.tasks);
  const visible = onlyChanges && previous ? rows.filter((r) => r.kind !== '沿用') : rows;
  return (
    <div className="plan-review">
      {!previous && plan.version > 1 && <small>未找到上一版计划，仅展示本版内容。</small>}
      <Members plan={plan} previous={previous} />
      {previous && (
        <div className="plan-counts">
          <strong>相对 v{previous.version} 的任务变化</strong>
          <span>
            {['新增', '修改', '移除', '沿用']
              .map((label) => label + ' ' + rows.filter((r) => r.kind === label).length)
              .join(' · ')}
          </span>
          <button
            type="button"
            className="proj-btn"
            aria-pressed={onlyChanges}
            onClick={() => setOnlyChanges(!onlyChanges)}
          >
            只看变化的任务
          </button>
        </div>
      )}
      {visible.map((row) => (
        <TaskRow key={String(row.task.id)} row={row} />
      ))}
      {!visible.length && onlyChanges && <small>任务内容没有变化。</small>}
      {previous && previous.reuse !== plan.reuse ? (
        <Comparison label="复用提交" before={previous.reuse} after={plan.reuse} />
      ) : (
        plan.reuse && (
          <div>
            复用提交 <code>{plan.reuse}</code>
          </div>
        )
      )}
      {previous && toText(previous.deferred ?? []) !== toText(plan.deferred ?? []) ? (
        <Comparison label="延期验收" before={previous.deferred} after={plan.deferred} />
      ) : (
        !!plan.deferred?.length && (
          <div>
            延期验收<pre>{toText(plan.deferred)}</pre>
          </div>
        )
      )}
    </div>
  );
}
