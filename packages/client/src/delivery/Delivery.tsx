import CopyButton from '../primitives/CopyButton';
import { useState } from 'react';
import { ReviewedFiles } from './ReviewedFiles';
import type { Snapshot, Values } from '@weave/contracts';
import { request, toText } from '../api/index';
import { desktopBridge, revealDesktopArtifact } from '../desktop/bridge';
import MarkdownText from '../primitives/MarkdownText';
type Paper = {
  kind: string;
  id: string;
  title: string;
  version: number;
  sections: { title: string; markdown: string }[];
  acceptanceCriteria?: { id: string; text: string; requirementIds: string[] }[];
};
type Verification = {
  branch: string;
  sha: string;
  review: {
    passed: boolean;
    candidate: string;
    design: { version: number };
    checks: { criterion: string; summary: string; passed: boolean; evidenceRefs: string[] }[];
    issues: unknown[];
  };
  retained: string[];
  summary: string;
  repairs: number;
};
const state: Record<string, string> = {
  written: '已写入',
  failed: '写入失败',
  copy: '已另存',
  kept: '已保留',
  queued: '等待写入',
  writing: '写入中',
  conflict: '文件已被修改',
  stale: '已有更新版本',
};
export function Delivery({
  v,
  online,
  canExport,
  readOnly = false,
  refresh,
  inspect,
  revision,
}: {
  revision: number;
  inspect: (ref: string) => void;
  v: Snapshot;
  online: boolean;
  canExport: boolean;
  /** 只读快照：隐藏应用、重试、覆盖与受审文件控件。 */
  readOnly?: boolean;
  refresh: () => void;
}) {
  const [busy, wait] = useState(false),
    [error, problem] = useState('');
  async function act(id: string, expectedVersion: number, action: string) {
    if (action === 'overwrite' && !confirm('覆盖这个文件中的本地修改？')) return;
    wait(true);
    problem('');
    try {
      await request('artifacts/' + id + '/retry', { expectedVersion, action });
      refresh();
    } catch (e) {
      problem((e as Error).message);
    } finally {
      wait(false);
    }
  }
  async function revealArtifact(id: string) {
    problem('');
    const result = await revealDesktopArtifact(v.workspaceId, id);
    if (!result.ok) problem(result.message);
  }
  const [chosen, choose] = useState('');
  const items = v.deliveries ?? [];
  const selected = items.length === 1 ? items[0] : items.find((item) => item.deliveryId === chosen);
  const papers = v.specifications as Paper[];
  const d = v.delivery as Verification | undefined;
  return (
    <>
      {items.length > 1 && (
        <label>
          选择受审交付
          <select value={chosen} onChange={(event) => choose(event.target.value)}>
            <option value="">请选择</option>
            {items.map((item) => (
              <option key={item.deliveryId} value={item.deliveryId}>
                {item.ownerNodeId} · 第 {item.generation} 代 · {item.branch}
              </option>
            ))}
          </select>
        </label>
      )}
      {selected && (
        <article className="stack outcome">
          <h2>独立审查通过</h2>
          <code>{selected.branch}</code>
          <div className="row">
            <code>{selected.sha}</code>
            <CopyButton label="复制提交" value={selected.sha} />
          </div>
          <MarkdownText text={selected.review.text} />
          {selected.review.evidence.map((e) => (
            <button key={e.ref} onClick={() => inspect(e.ref)}>
              查看证据 · {e.tool}
            </button>
          ))}
          {!readOnly && (
            <ReviewedFiles
              key={selected.deliveryId}
              id={v.id}
              deliveryId={selected.deliveryId}
              sha={selected.sha}
              online={online}
              revision={revision}
            />
          )}
        </article>
      )}
      {d?.sha && d.review?.candidate === d.sha && d.review.passed && Array.isArray(d.review.checks) && (
        <>
          {!readOnly && (
            <ReviewedFiles key={d.sha} id={v.id} sha={d.sha} online={online} revision={revision} />
          )}
          <article className="stack outcome">
            <h2>独立审查通过</h2>
            <p>
              设计 v{String(d.review.design?.version)} · 返工 {Number(d.repairs)} 次
            </p>
            <code>{String(d.branch)}</code>
            <div className="row">
              <code>{String(d.sha)}</code>
              <CopyButton label="复制提交" value={d.sha} />
            </div>
            <MarkdownText text={String(d.summary)} />
            <h3>验收证据</h3>
            {d.review.checks.map((c) => (
              <details key={c.criterion}>
                <summary>
                  {String(c.criterion)} · {c.passed ? '通过' : '未通过'} · {String(c.summary)}
                </summary>
                {c.evidenceRefs.map((ref, i) => (
                  <button key={ref} onClick={() => inspect(ref)}>
                    查看证据 {i + 1}
                  </button>
                ))}
              </details>
            ))}
            {!!d.review.issues?.length && <pre>{toText(d.review.issues)}</pre>}
            {!!d.retained?.length && (
              <>
                <h3>保留的工作树</h3>
                <pre>{toText(d.retained)}</pre>
              </>
            )}
          </article>
        </>
      )}
      {papers.map((p) => (
        <article className="outcome stack" key={p.id}>
          <small>
            {p.kind === 'design' ? '已发布设计' : '已获准需求'} · v{String(p.version)}
          </small>
          <h3>{String(p.title)}</h3>
          <details>
            <summary>展开正文</summary>
            {p.sections.map((s, i) => (
              <section key={i}>
                <h4>{String(s.title)}</h4>
                <MarkdownText text={String(s.markdown)} />
              </section>
            ))}
          </details>
          {Array.isArray(p.acceptanceCriteria) &&
            p.acceptanceCriteria.map((a) => (
              <p key={a.id}>
                <strong>{String(a.id)}</strong>　{String(a.text)}{' '}
                <small>{a.requirementIds?.join(' · ')}</small>
              </p>
            ))}
        </article>
      ))}
      {v.output?.text != null && <MarkdownText text={String(v.output.text)} />}
      {!v.output && <p>{v.reason ?? '尚未产生正式交付，已发布的文件可单独核对。'}</p>}
      {v.output && (
        <details open={!papers.length && !d}>
          <summary>完整运行结果</summary>
          <pre>{toText(v.output)}</pre>
        </details>
      )}
      {!!v.artifacts.length && <h3>导出文件</h3>}
      {error && <p role="alert">{error}</p>}
      {v.artifacts.map((row) => {
        const item = row.value,
          s = String(item.status);
        return (
          <div key={row.id} className="outcome stack">
            <strong>
              {state[s] ?? s} · v{String((item.source as Values).version)}
            </strong>
            <code>{String(item.copy ?? item.path)}</code>
            {item.reason != null && <small>{String(item.reason)}</small>}
            {!readOnly && (
              <div className="row">
                {Object.entries({
                  ...(s !== 'stale' ? { retry: '重试导出' } : {}),
                  ...(s === 'conflict' ? { keep: '保留本地文件', overwrite: '确认覆盖' } : {}),
                  copy: '另存一份',
                }).map(([action, label]) => (
                  <button
                    key={action}
                    disabled={!canExport || busy || ['queued', 'writing'].includes(s)}
                    className={action === 'overwrite' ? 'danger' : ''}
                    onClick={() => act(row.id, row.version, action)}
                  >
                    {label}
                  </button>
                ))}
                {desktopBridge() && ['written', 'kept', 'copy', 'conflict'].includes(s) && (
                  <button type="button" onClick={() => void revealArtifact(row.id)}>
                    在文件管理器中显示
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
