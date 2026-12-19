import { useEffect, useRef, useState } from "react";
import McpLibrary from './McpLibrary';
import SkillLibrary from './SkillLibrary';
import type { ToolLibrary as Catalog } from "@weave/contracts";
import { request } from "../api/index";
import Icon, { type IconName } from "../primitives/Icon";
import { useModalDialog } from "../projects/useModalDialog";

type Tool = Catalog["tools"][number];

const icons: Record<string, IconName> = {
  file: "folder2",
  shell: "terminal",
  user: "chat-dots",
  memory: "collection",
  team: "people",
  graph: "diagram-3",
  discussion: "chat-square-text",
  spec: "file-earmark-ruled",
  planning: "list-task",
  execution: "play-fill",
  report: "clipboard-check",
  delivery: "check2-circle",
};

function parametersOf(tool: Tool) {
  return Object.entries(
    (tool.parameters.properties ?? {}) as Record<string, unknown>,
  );
}

function ToolDetails({ tool, onClose }: { tool: Tool; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel, requestClose } = useModalDialog({ dialog, onClose });
  const properties = parametersOf(tool);
  const required = Array.isArray(tool.parameters.required)
    ? tool.parameters.required
    : [];
  return (
    <dialog
      ref={dialog}
      className="proj-dialog lib-tool-dialog"
      aria-labelledby="tool-name"
      onCancel={onCancel}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="tool-name" tabIndex={-1}>
            {tool.name}
          </h2>
          <p>{tool.description}</p>
        </header>
        <div className="proj-dialog-body">
          <section>
            <h3>启用条件</h3>
            <p className="lib-hint">{tool.activation}</p>
          </section>
          <section>
            <h3>参数</h3>
            {tool.example && <p className="lib-hint">{tool.example}</p>}
            {!properties.length && <p className="lib-hint">无参数</p>}
            {properties.map(([name, schema]) => {
              const fields =
                schema && typeof schema === "object"
                  ? (schema as Record<string, unknown>)
                  : {};
              const { type, description, ...constraints } = fields;
              return (
                <div className="lib-tool-param" key={name}>
                  <div className="lib-row-title">
                    <code>{name}</code>
                    {typeof type === "string" && (
                      <span className="lib-code">{type}</span>
                    )}
                    <span className="proj-badge">
                      {required.includes(name) ? "必填" : "可选"}
                    </span>
                  </div>
                  {typeof description === "string" && (
                    <p className="lib-hint">{description}</p>
                  )}
                  {(Object.keys(constraints).length > 0 ||
                    typeof type !== "string") && (
                    <details>
                      <summary>查看参数约束</summary>
                      <pre className="library-tool-text">
                        {JSON.stringify(schema, null, 2)}
                      </pre>
                    </details>
                  )}
                </div>
              );
            })}
          </section>
          <section>
            <h3>单工具指导示例</h3>
            <pre className="library-tool-text">{tool.guidance}</pre>
          </section>
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" className="proj-btn" onClick={requestClose}>
            关闭
          </button>
        </footer>
      </div>
    </dialog>
  );
}

export default function ToolLibrary({ projectId }: { projectId: string }) {
  const [tab, setTab] = useState<'tools' | 'skills' | 'mcp'>('tools');
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [search, setSearch] = useState("");
  const [group, setGroup] = useState("");
  const [selected, select] = useState<Tool>();
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void request<Catalog>("tool-library", undefined, "GET", controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setCatalog(next);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError((cause as Error).message);
      });
    return () => controller.abort();
  }, [attempt]);
  const query = search.trim().toLowerCase();
  const groups = catalog?.groups
    .filter(({ id }) => !group || group === id)
    .map(({ id, label }) => ({
      id,
      label,
      tools: catalog.tools.filter(
        (tool) =>
          tool.group === id &&
          [tool.name, tool.description, label].some((s) =>
            s.toLowerCase().includes(query),
          ),
      ),
    }))
    .filter(({ tools }) => tools.length > 0);

  return (
    <div className="lib-page lib-tool-page">
      <header className="lib-head">
        <div>
          <p className="lib-eyebrow">资源</p>
          <h1>能力库</h1>
          <p>
            管理内置工具、工程技能与 MCP 服务；实际可用范围取决于角色绑定、工程授权和运行阶段。
          </p>
        </div>
        {tab === 'tools' && catalog && (
          <div className="lib-head-actions lib-tool-filters">
            <label className="proj-field">
              <input
                type="search"
                aria-label="搜索工具"
                placeholder="搜索名称、用途或分组"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            <label className="proj-field">
              <select
                aria-label="工具分组"
                value={group}
                onChange={(event) => setGroup(event.target.value)}
              >
                <option value="">全部分组</option>
                {catalog.groups.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </header>
      <nav className="lib-tabs" aria-label="能力库页签">
        <button
          type="button"
          className={'proj-btn' + (tab === 'tools' ? ' primary' : '')}
          aria-pressed={tab === 'tools'}
          onClick={() => setTab('tools')}
        >
          内置工具
        </button>
        <button
          type="button"
          className={'proj-btn' + (tab === 'skills' ? ' primary' : '')}
          aria-pressed={tab === 'skills'}
          onClick={() => setTab('skills')}
        >
          Skills
        </button>
        <button
          type="button"
          className={'proj-btn' + (tab === 'mcp' ? ' primary' : '')}
          aria-pressed={tab === 'mcp'}
          onClick={() => setTab('mcp')}
        >
          MCP 服务
        </button>
      </nav>
      {tab === 'skills' && <SkillLibrary projectId={projectId} />}
      {tab === 'mcp' && <McpLibrary projectId={projectId} />}
      {tab === 'tools' && (<>
      {error && (
        <div className="proj-alert" role="alert">
          <span>读取能力库失败：{error}</span>
          <button
            type="button"
            className="proj-btn"
            onClick={() => retry(attempt + 1)}
          >
            重试
          </button>
        </div>
      )}
      {!error && !catalog && (
        <p className="proj-hint" role="status">
          正在加载能力库…
        </p>
      )}
      {groups?.map(({ id, label, tools }) => (
        <section className="lib-section" key={id}>
          <header className="lib-section-head">
            <h2>
              {label}
              <span className="studio-count">{tools.length}</span>
            </h2>
          </header>
          <div className="lib-agent-grid lib-tool-cards">
            {tools.map((tool) => (
              <article className="lib-card lib-agent-card" key={tool.id}>
                <header className="lib-agent-head">
                  <Icon name={icons[id] ?? "wrench"} size={26} />
                  <div className="lib-row-title">
                    <strong>{tool.name}</strong>
                  </div>
                  <span className="lib-code">
                    {parametersOf(tool).length} 个参数
                  </span>
                </header>
                <p className="lib-hint">{tool.description}</p>
                <dl className="lib-agent-meta">
                  <div>
                    <dt>启用条件</dt>
                    <dd>{tool.activation}</dd>
                  </div>
                </dl>
                <div className="lib-agent-actions">
                  <button
                    type="button"
                    className="proj-btn"
                    aria-label={"查看详情 " + tool.name}
                    aria-haspopup="dialog"
                    onClick={() => select(tool)}
                  >
                    <Icon name="eye" size={14} /> 查看详情
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      ))}
      {groups?.length === 0 && (
        <div className="lib-empty" role="status">
          <span>{query || group ? "没有匹配的工具" : "暂无工具"}</span>
          {(query || group) && (
            <button
              type="button"
              className="proj-btn"
              onClick={() => {
                setSearch("");
                setGroup("");
              }}
            >
              清除筛选
            </button>
          )}
        </div>
      )}
      {selected && (
        <ToolDetails tool={selected} onClose={() => select(undefined)} />
      )}
      </>)}
    </div>
  );
}
