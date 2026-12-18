import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { RerunPreview, RerunPreviewNode, Values } from '@weave/core/public';
import { status, type NodeCatalog } from '../api/index';
import { projects } from '../api/projects';
import { portBaseType } from '../library/agentLogic';
import { simpleError } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';
import { runFrameTitle } from './frameLogic';
import {
  applyRerunJson,
  mergeRerunInput,
  parseRerunInputs,
  rerunExecutable,
  rerunInputText,
  rerunIssueHints,
  rerunIssueText,
  rerunSwitchDraft,
  rerunUpstreamChoices,
  shortRunId,
  type RerunUpstreamChoice,
} from './runLogic';
import type { RunSnapshot } from './types';

export type RerunDialogTarget = {
  slotId: string;
  node: string;
  label?: string;
  only: boolean;
};

function NodeGroup({ title, items }: { title: string; items: RerunPreviewNode[] }) {
  if (!items.length) return null;
  return (
    <div className="run-rerun-group">
      <h4>
        {title}（{items.length}）
      </h4>
      <ul>
        {items.map((item, index) => (
          <li key={item.node + ':' + index}>
            {item.label || item.node}
            {item.status && <small> · {status(item.status)}</small>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Upstream node rows with a switch button; entries without a root slot are disabled with a reason. */
export function RerunUpstreamList({
  choices,
  disabled = false,
  onSwitch,
}: {
  choices: RerunUpstreamChoice[];
  disabled?: boolean;
  onSwitch: (choice: RerunUpstreamChoice) => void;
}) {
  if (!choices.length) return <p className="run-hint">当前目标没有上游节点。</p>;
  return (
    <ul className="run-rerun-upstream-list">
      {choices.map((choice) => (
        <li key={choice.node} className={choice.disabled ? 'is-disabled' : undefined}>
          <span>
            {choice.label || choice.node}
            {choice.status && <small> · {status(choice.status)}</small>}
          </span>
          {choice.disabled ? (
            <small className="run-rerun-upstream-reason" role="status">
              {choice.reason ?? '根帧缺少该节点的活动槽位，无法从此节点重跑。'}
            </small>
          ) : (
            <button type="button" className="proj-btn" disabled={disabled} onClick={() => onSwitch(choice)}>
              改从此节点重跑
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Preview and start a partial rerun (or single-node trial) from a root-frame slot. */
export default function RerunDialog({
  projectId,
  runId,
  snapshot,
  target,
  nodes,
  onClose,
  onStarted,
  onTargetChange,
}: {
  projectId: string;
  runId: string;
  snapshot: RunSnapshot;
  target: RerunDialogTarget;
  nodes?: NodeCatalog;
  onClose: () => void;
  onStarted: (runId: string) => void;
  /** Optional: inform the caller when another root-frame node becomes the target. */
  onTargetChange?: (target: RerunDialogTarget) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel } = useModalDialog({ dialog, onClose });
  const [only, setOnly] = useState(target.only);
  const [current, setCurrent] = useState<{ slotId: string; node: string; label?: string }>(() => ({
    slotId: target.slotId,
    node: target.node,
    ...(target.label ? { label: target.label } : {}),
  }));
  const [preview, setPreview] = useState<RerunPreview>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState('');
  const [jsonText, setJsonText] = useState('');
  const [jsonError, setJsonError] = useState('');
  const alive = useRef(true);
  const previewToken = useRef(0);
  const valuesRef = useRef<Record<string, string>>({});
  const dirtyRef = useRef<Record<string, boolean>>({});
  const firstOnly = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function setValue(port: string, value: string) {
    valuesRef.current = { ...valuesRef.current, [port]: value };
    dirtyRef.current = { ...dirtyRef.current, [port]: true };
    setValues(valuesRef.current);
    setDirty(dirtyRef.current);
    if (problem) setProblem('');
  }

  function applyPreview(next: RerunPreview, resetValues: boolean) {
    const nextDirty = resetValues ? {} : { ...dirtyRef.current };
    const validPorts = new Set(next.inputs.map((input) => input.port));
    for (const port of Object.keys(nextDirty)) if (!validPorts.has(port)) delete nextDirty[port];
    const nextValues: Record<string, string> = {};
    for (const input of next.inputs) {
      const previous = valuesRef.current[input.port];
      nextValues[input.port] =
        !resetValues && nextDirty[input.port] && previous !== undefined
          ? previous
          : rerunInputText(input.type, next.input?.[input.port]);
    }
    dirtyRef.current = nextDirty;
    valuesRef.current = nextValues;
    setDirty(nextDirty);
    setValues(nextValues);
    setPreview(next);
  }

  function buildOverrides(current = preview): { values: Values; errors: string[] } {
    if (!current) return { values: {}, errors: [] };
    const raw: Record<string, string> = {};
    for (const [port, changed] of Object.entries(dirtyRef.current)) {
      if (changed) raw[port] = valuesRef.current[port] ?? '';
    }
    return parseRerunInputs(current.inputs, raw);
  }

  async function requestPreview(
    slotId: string,
    onlyValue: boolean,
    overrides: Values,
    resetValues: boolean,
  ): Promise<RerunPreview | undefined> {
    const token = ++previewToken.current;
    setLoading(true);
    setProblem('');
    try {
      const next = await projects.rerunPreview(projectId, runId, {
        slotId,
        only: onlyValue,
        ...(Object.keys(overrides).length ? { inputs: overrides } : {}),
      });
      if (!alive.current || token !== previewToken.current) return undefined;
      applyPreview(next, resetValues);
      return next;
    } catch (failure) {
      if (alive.current && token === previewToken.current)
        setProblem(simpleError(failure, '无法读取重跑预览，请重试。'));
      return undefined;
    } finally {
      if (alive.current && token === previewToken.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (firstOnly.current) {
      firstOnly.current = false;
      void requestPreview(current.slotId, only, {}, true);
      return;
    }
    const build = buildOverrides(preview);
    if (build.errors.length) {
      setProblem(build.errors.join(' '));
      return;
    }
    setPreview(undefined);
    void requestPreview(current.slotId, only, build.values, false);
    // The preview request reads the latest only/values refs; only toggles trigger a new read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [only]);

  function updatePreview() {
    const build = buildOverrides(preview);
    if (build.errors.length) {
      setProblem(build.errors.join(' '));
      return;
    }
    void requestPreview(current.slotId, only, build.values, false);
  }

  function fillJson() {
    if (!preview) return;
    const build = buildOverrides(preview);
    const effective = mergeRerunInput(preview, build.errors.length ? {} : build.values);
    const known = new Set(preview.inputs.map((input) => input.port));
    for (const port of Object.keys(effective)) if (!known.has(port)) delete effective[port];
    setJsonText(JSON.stringify(effective, null, 2));
    setJsonError('');
  }

  function applyJson() {
    if (!preview) return;
    const draft = applyRerunJson(preview, jsonText);
    valuesRef.current = draft.values;
    dirtyRef.current = draft.dirty;
    setValues(draft.values);
    setDirty(draft.dirty);
    if (draft.errors.length) {
      setJsonError(draft.errors.join(' '));
      return;
    }
    setJsonError('');
    setProblem('');
    void requestPreview(current.slotId, only, draft.overrides, false);
  }

  function switchToChoice(choice: RerunUpstreamChoice) {
    if (loading) return;
    if (choice.slotId && choice.slotId === current.slotId) return;
    const draft = rerunSwitchDraft(choice, only);
    if ('error' in draft) {
      setProblem(draft.error);
      return;
    }
    previewToken.current += 1;
    const next = {
      slotId: draft.target.slotId,
      node: draft.target.node,
      ...(draft.target.label ? { label: draft.target.label } : {}),
    };
    setCurrent(next);
    valuesRef.current = draft.values;
    dirtyRef.current = draft.dirty;
    setValues(draft.values);
    setDirty(draft.dirty);
    setJsonText(draft.jsonText);
    setJsonError('');
    setPreview(undefined);
    setProblem('');
    onTargetChange?.(draft.target);
    void requestPreview(draft.request.slotId, draft.request.only, draft.request.inputs, true);
  }

  function switchBySlot(slotId: string) {
    if (loading || slotId === current.slotId) return;
    const slot = snapshot.graph.slots.find((item) => item.id === slotId);
    if (!slot) {
      setProblem('根帧缺少该节点的活动槽位，无法切换目标。');
      return;
    }
    const node = snapshot.graph.graph.nodes.find((item) => item.id === slot.node);
    switchToChoice({
      node: slot.node,
      label: runFrameTitle(node, slot.node, nodes),
      status: slot.status,
      slotId: slot.id,
      disabled: false,
    });
  }

  async function execute(event?: FormEvent) {
    event?.preventDefault();
    if (loading) return;
    const build = buildOverrides(preview);
    if (build.errors.length) {
      setProblem(build.errors.join(' '));
      return;
    }
    const overrides = build.values;
    const hasOverrides = Object.keys(overrides).length > 0;
    const changed = Object.values(dirtyRef.current).some(Boolean);
    let nextPreview = preview;
    if (!nextPreview || changed || !rerunExecutable(nextPreview)) {
      nextPreview = await requestPreview(current.slotId, only, overrides, false);
      if (!nextPreview) return;
    }
    if (!rerunExecutable(nextPreview)) {
      setProblem('存在阻塞项，暂时不能运行；请先补充输入或处理下方列出的问题。');
      return;
    }
    setLoading(true);
    setProblem('');
    try {
      const result = await projects.rerunFrom(projectId, runId, {
        slotId: current.slotId,
        only,
        ...(hasOverrides ? { inputs: overrides } : {}),
        expectedVersion: snapshot.version,
      });
      if (!alive.current) return;
      onStarted(result.runId);
    } catch (failure) {
      if (alive.current) setProblem(simpleError(failure, '局部重跑失败，请查看原因后重试。'));
    } finally {
      if (alive.current) setLoading(false);
    }
  }

  const heading = only ? '单节点试跑' : '从此节点运行';
  const executable = rerunExecutable(preview);
  const changed = Object.values(dirty).some(Boolean);
  const startDisabled = loading || !preview || (!executable && !changed);
  const changeNotes: string[] = [];
  if (preview?.changes.workflowVersion?.changed) {
    changeNotes.push('工作流已更改，本次重跑沿用原运行的快照');
  }
  if (preview?.changes.workspace?.length)
    changeNotes.push('工作区设置变化：' + preview.changes.workspace.join('、'));
  if (preview?.changes.grants?.length) changeNotes.push('授权变化：' + preview.changes.grants.join('、'));
  const upstreamChoices = preview ? rerunUpstreamChoices(preview.upstream, snapshot.graph.slots) : [];
  const rootSlots = snapshot.graph.slots;

  return (
    <dialog
      ref={dialog}
      className="run-dialog run-rerun-dialog"
      aria-labelledby="run-rerun-title"
      onCancel={onCancel}
    >
      <form
        className="run-form"
        onSubmit={(event) => {
          void execute(event);
        }}
        noValidate
      >
        <header className="run-dialog-head">
          <div>
            <h2 id="run-rerun-title">{heading}</h2>
            <p>
              {current.label || current.node} · 节点 <code>{current.node}</code> · 节点槽{' '}
              <code title={current.slotId}>{shortRunId(current.slotId)}</code>
            </p>
          </div>
          <button type="button" className="proj-btn" onClick={onClose} disabled={loading}>
            关闭
          </button>
        </header>
        <div className="run-fields">
          <label className="run-choice">
            <input
              type="checkbox"
              checked={only}
              disabled={loading}
              onChange={(event) => setOnly(event.target.checked)}
            />
            仅试跑此节点（不执行后代节点）
          </label>
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          {loading && !preview && <p role="status">正在读取重跑预览…</p>}
          {preview && (
            <>
              <p className={'run-rerun-state ' + (executable ? 'is-ok' : 'is-blocked')} role="status">
                {executable
                  ? '可以运行 · 新运行会保留可复用节点并重置目标及其后代'
                  : '存在阻塞项，暂时不能运行'}
                {loading ? ' · 正在检查…' : ''}
              </p>
              {preview.issues.length > 0 && (
                <>
                  <ul className="run-rerun-issues" aria-label="阻塞项">
                    {preview.issues.map((issue, index) => (
                      <li key={issue.code + ':' + index}>{rerunIssueText(issue)}</li>
                    ))}
                  </ul>
                  {rerunIssueHints(preview.issues).length > 0 && (
                    <ul className="run-rerun-hints" aria-label="处理建议">
                      {rerunIssueHints(preview.issues).map((hint) => (
                        <li key={hint}>{hint}</li>
                      ))}
                    </ul>
                  )}
                </>
              )}
              {changeNotes.length > 0 && (
                <ul className="run-rerun-changes" aria-label="变化提示">
                  {changeNotes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
              {(preview.operations.unresolved.length > 0 || preview.operations.repeated.length > 0) && (
                <div className="run-rerun-group">
                  <h4>外部操作</h4>
                  <ul>
                    {preview.operations.unresolved.map((operation) => (
                      <li key={operation.id}>
                        待核对 {operation.kind} · {operation.id}
                        {operation.node ? ' · 节点 ' + operation.node : ''} · {operation.status}
                        {operation.sourceNode ? ' · 来源 ' + operation.sourceNode : ''}
                      </li>
                    ))}
                    {preview.operations.repeated.map((operation) => (
                      <li key={operation.id}>
                        可能重复 {operation.kind} · {operation.id}
                        {operation.node ? ' · 节点 ' + operation.node : ''} · {operation.status}
                        {operation.sourceNode ? ' · 来源 ' + operation.sourceNode : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="run-rerun-groups">
                <NodeGroup title="复用节点" items={preview.reusable} />
                <NodeGroup title="重置并重新执行" items={preview.reset} />
                <NodeGroup title="跳过节点" items={preview.skipped} />
              </div>
              <section className="run-rerun-targets" aria-label="改选目标节点">
                <h4>改选目标节点</h4>
                <label className="run-field">
                  <span className="run-field-label">根帧节点</span>
                  <select
                    aria-label="改选根帧节点"
                    value={current.slotId}
                    disabled={loading}
                    onChange={(event) => switchBySlot(event.target.value)}
                  >
                    {!rootSlots.some((slot) => slot.id === current.slotId) && (
                      <option value={current.slotId}>{current.label || current.node}（当前目标）</option>
                    )}
                    {rootSlots.map((slot) => {
                      const rootNode = snapshot.graph.graph.nodes.find((item) => item.id === slot.node);
                      return (
                        <option key={slot.id} value={slot.id}>
                          {runFrameTitle(rootNode, slot.node, nodes)} · {status(slot.status)} ·{' '}
                          {shortRunId(slot.id)}
                        </option>
                      );
                    })}
                  </select>
                </label>
                <h5>上游节点（{preview.upstream.length}）</h5>
                <RerunUpstreamList choices={upstreamChoices} disabled={loading} onSwitch={switchToChoice} />
                <p className="run-hint">
                  改选目标会保留当前“仅试跑此节点”选择，并清空已填写的输入后重新预览。
                </p>
              </section>
              <section className="run-rerun-inputs" aria-label="目标输入">
                <h4>目标输入</h4>
                {preview.inputs.length === 0 && <p className="run-hint">该节点没有输入端口。</p>}
                {preview.inputs.map((input) => {
                  const base = portBaseType(input.type);
                  const value = values[input.port] ?? '';
                  const common = {
                    'aria-label': '输入 ' + input.port,
                    value,
                    disabled: loading,
                    onChange: (event: { target: { value: string } }) =>
                      setValue(input.port, event.target.value),
                  };
                  return (
                    <label className="run-field" key={input.port}>
                      <span className="run-field-label">
                        <span>
                          {input.port} <small>{input.type}</small>{' '}
                          {input.required && <span className="proj-required">必填</span>}
                        </span>
                        <small>
                          {input.supplied ? '已提供' : '缺少输入'}
                          {input.source
                            ? ' · 来源 ' +
                              (
                                {
                                  original: '原输入',
                                  upstream: '上游',
                                  constant: '常量',
                                  override: '覆盖',
                                } as Record<string, string>
                              )[input.source]
                            : ''}
                        </small>
                      </span>
                      {base === 'Boolean' ? (
                        <select {...common}>
                          <option value="">使用当前值</option>
                          <option value="true">true</option>
                          <option value="false">false</option>
                        </select>
                      ) : base === 'Number' ? (
                        <input type="number" {...common} />
                      ) : base === 'JSON' || !['String', 'File', 'Directory'].includes(base) ? (
                        <textarea rows={3} spellCheck={false} {...common} />
                      ) : (
                        <input type="text" {...common} />
                      )}
                      {dirty[input.port] && <small>已修改，将覆盖当前输入</small>}
                    </label>
                  );
                })}
                <p className="run-hint">
                  留空表示不覆盖当前输入；修改后可点击“更新预览”，或直接开始运行（会先重新校验预览）。
                </p>
                <details
                  className="run-rerun-json"
                  onToggle={(event) => {
                    if (event.currentTarget.open) fillJson();
                  }}
                >
                  <summary>高级：编辑 inputs JSON</summary>
                  <p className="run-hint">
                    直接编辑要覆盖的端口值（JSON 对象），应用后会重新读取预览；省略的端口不覆盖当前输入。
                  </p>
                  <textarea
                    aria-label="inputs JSON"
                    rows={6}
                    spellCheck={false}
                    value={jsonText}
                    disabled={loading}
                    onChange={(event) => {
                      setJsonText(event.target.value);
                      if (jsonError) setJsonError('');
                    }}
                  />
                  {jsonError && (
                    <p className="proj-alert" role="alert">
                      {jsonError}
                    </p>
                  )}
                  <div className="run-save-actions">
                    <button
                      type="button"
                      className="proj-btn"
                      disabled={loading || !preview}
                      onClick={applyJson}
                    >
                      应用 JSON 并重新预览
                    </button>
                  </div>
                </details>
              </section>
            </>
          )}
        </div>
        <footer className="run-dialog-foot">
          <p className="run-foot-status" role="status">
            {loading ? (preview ? '正在更新预览…' : '正在读取重跑预览…') : ''}
          </p>
          <button type="button" className="proj-btn" disabled={loading} onClick={onClose}>
            取消
          </button>
          <button type="button" className="proj-btn" disabled={loading} onClick={updatePreview}>
            {preview ? '更新预览' : '重新预览'}
          </button>
          <button type="submit" className="proj-btn primary" disabled={startDisabled}>
            {loading ? '正在检查…' : '开始运行'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
