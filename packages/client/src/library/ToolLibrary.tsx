import { useEffect, useState } from 'react';
import type { ToolLibrary as Catalog } from '@weave/core/public';
import { request } from '../api/index';

function ToolParameters({ parameters }: { parameters: Record<string, unknown> }) {
  const properties = Object.entries((parameters.properties ?? {}) as Record<string, unknown>);
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  if (!properties.length) return <p>无参数</p>;
  return (
    <table>
      <thead><tr><th>名称</th><th>必填</th><th>约束</th></tr></thead>
      <tbody>
        {properties.map(([name, schema]) => (
          <tr key={name}>
            <th scope="row"><code>{name}</code></th>
            <td>{required.includes(name) ? '是' : '否'}</td>
            <td><pre className="library-tool-text">{JSON.stringify(schema, null, 2)}</pre></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function ToolLibrary() {
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [search, setSearch] = useState('');
  const [selected, select] = useState('base');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void request<Catalog>('tool-library', undefined, 'GET', controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setCatalog(next);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError((cause as Error).message);
      });
    return () => controller.abort();
  }, [attempt]);
  const query = search.trim().toLowerCase();
  const matches = catalog?.tools.filter(
    (entry) => (entry.name + ' ' + entry.description).toLowerCase().includes(query),
  ) ?? [];
  const tool = matches.find(({ id }) => id === selected) ?? (query ? matches[0] : undefined);
  return (
    <section className="library-tool-page">
      <h1>工具库</h1>
      {error && (
        <p role="alert">
          {error}{' '}
          <button type="button" onClick={() => retry(attempt + 1)}>
            重试
          </button>
        </p>
      )}
      {!error && !catalog && <p role="status">正在加载工具库</p>}
      {catalog && (
        <div className="library-tool-grid">
          <nav className="stack" aria-label="工具分组">
            <input
              type="search"
              aria-label="搜索工具"
              placeholder="搜索工具"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <button
              type="button"
              aria-current={!query && !tool || undefined}
              onClick={() => { setSearch(''); select('base'); }}
            >
              基础提示词
            </button>
            {catalog.groups.map(({ id, label }) => {
              const tools = matches.filter((entry) => entry.group === id);
              return (
                tools.length > 0 && (
                  <section key={id} className="stack">
                    <h2>{label}</h2>
                    {tools.map((entry) => (
                      <button
                        type="button"
                        key={entry.id}
                        aria-current={entry.id === tool?.id || undefined}
                        onClick={() => select(entry.id)}
                      >
                        {entry.name}
                      </button>
                    ))}
                  </section>
                )
              );
            })}
          </nav>
          <article className="stack">
            {query && !matches.length ? (
              <>
                <p role="status">没有匹配的工具</p>
                <button type="button" onClick={() => setSearch('')}>清除搜索</button>
              </>
            ) : tool ? (
              <>
                <h2>{tool.name}</h2>
                <p>{tool.description}</p>
                <h3>启用条件</h3>
                <p>{tool.activation}</p>
                <h3>参数</h3>
                {tool.example && <p>{tool.example}</p>}
                <ToolParameters parameters={tool.parameters} />
                <h3>单工具指导示例</h3>
                <pre className="library-tool-text">{tool.guidance}</pre>
              </>
            ) : (
              <>
                <h2>基础提示词</h2>
                <pre className="library-tool-text">{catalog.basePrompt}</pre>
              </>
            )}
          </article>
        </div>
      )}
    </section>
  );
}
