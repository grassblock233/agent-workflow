import type { Trace } from '@weave/contracts';

export function agentUsage(entries: readonly Trace[]) {
  const agents = new Map<string, { name: string; calls: number; input: number; output: number; missing: number }>();
  for (const row of entries) {
    if (row.type !== 'business' && row.type !== 'summary') continue;
    const data = row.detail as { agent?: string; instance?: string; reply?: { usage?: { input?: number; output?: number } } };
    const key = data?.instance ?? data?.agent ?? row.nodeInvocationId;
    const stats = agents.get(key) ?? { name: data?.agent ?? key, calls: 0, input: 0, output: 0, missing: 0 };
    const usage = data?.reply?.usage;
    stats.calls++;
    stats.input += usage?.input ?? 0;
    stats.output += usage?.output ?? 0;
    if (usage?.input == null || usage.output == null) stats.missing++;
    agents.set(key, stats);
  }
  return [...agents.values()];
}

export default function AgentUsage({ entries }: { entries: readonly Trace[] }) {
  const rows = agentUsage(entries);
  if (!rows.length) return null;
  return (
    <details style={{ fontSize: 12, maxHeight: 140, overflow: 'auto', flexShrink: 0 }}>
      <summary style={{ cursor: 'pointer' }}>
        已加载模型调用 {rows.reduce((sum, r) => sum + r.calls, 0)} 次 ·
        已上报 {rows.reduce((sum, r) => sum + r.input + r.output, 0)} Token
        {rows.some(r => r.missing) && '（用量不完整）'}
      </summary>
      {rows.map((r, i) => <p key={i}>
        {r.name} · {r.calls} 次 · 输入 {r.input} · 输出 {r.output}
        {r.missing > 0 && ' · ' + r.missing + ' 次未完整上报'}
      </p>)}
    </details>
  );
}
