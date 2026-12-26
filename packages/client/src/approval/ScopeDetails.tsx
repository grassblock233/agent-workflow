import type { Values } from '@weave/contracts';

export function ScopeDetails({ data }: { data: Values }) {
  const findings = Array.isArray(data.findings) ? data.findings : [];
  return (
    <section className="stack">
      {typeof data.warning === 'string' && <p className="notice">{data.warning}</p>}
      {findings.length > 0 ? (
        <strong>需核对的变更 · {findings.length} 项</strong>
      ) : (
        !data.warning && Array.isArray(data.findings) && <p>未发现明显越界，请核对实际差异。</p>
      )}
      {findings.map((row, index) => (
        <article className="notice" key={index}>
          <strong>
            {String(row.path)}
            {row.line && ' · ' + row.side + '第 ' + row.line + ' 行'}
          </strong>
          {typeof row.text === 'string' && <pre>{row.text}</pre>}
          <p>原因　{String(row.reason)}</p>
          <p>影响　{String(row.impact)}</p>
        </article>
      ))}
      {Array.isArray(data.extra) && data.extra.length > 0 && <p>计划外文件　{data.extra.join('、')}</p>}
      {data.scope != null && (
        <details>
          <summary>已确认的修订清单</summary>
          <pre>{JSON.stringify(data.scope, null, 2)}</pre>
        </details>
      )}
      <strong>完整差异</strong>
      <pre>{String(data.diff)}</pre>
    </section>
  );
}
