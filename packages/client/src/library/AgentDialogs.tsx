import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { LibraryAgent, LibraryReference } from '../api/library';
import { libraryApi } from '../api/library';
import Icon from '../primitives/Icon';
import { describeProjectError, errorCode } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';
import { agentScopeLabel, referenceLabel, versionList } from './logic';

type ImportSource = Pick<LibraryAgent, 'id' | 'name' | 'scope' | 'version' | 'versions'> & {
  scope: 'builtin' | 'global';
};

export function ImportAgentDialog({
  trigger,
  projectId,
  source,
  onClose,
  onDone,
}: {
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  source: ImportSource;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const targetInput = useRef<HTMLInputElement>(null);
  const [targetId, setTargetId] = useState(source.id);
  const [name, setName] = useState(source.name);
  const versions = versionList(source);
  const [version, setVersion] = useState(String(source.version));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: targetInput,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!targetId.trim()) {
      setProblem('请输入目标 ID。');
      targetInput.current?.focus();
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await libraryApi.importAgent(projectId, {
        id: source.id,
        scope: source.scope,
        version: Number(version) || undefined,
        targetId: targetId.trim(),
        name: name.trim() || undefined,
      });
      await onDone();
      close();
    } catch (error) {
      const code = errorCode(error);
      const text = describeProjectError(error, 'library');
      setProblem(
        code === 'AGENT_EXISTS'
          ? text + ' 可修改“工程内 ID”后重试。'
          : code === 'NAME_CONFLICT'
            ? text + ' 可修改“工程内名称”后重试。'
            : text,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="agent-import-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="agent-import-title">复制角色到工程</h2>
          <p>
            来源：{source.name} · {agentScopeLabel(source.scope)} · v{source.version}
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="agent-import-id">
              工程内 ID <span className="proj-required">必填</span>
            </label>
            <input
              ref={targetInput}
              id="agent-import-id"
              value={targetId}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => {
                setTargetId(event.target.value);
                if (problem) setProblem('');
              }}
            />
            <small>工程内角色以该 ID 被工作流引用；同 ID 会覆盖同名的全局/内置角色。</small>
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="agent-import-name">
              工程内名称
            </label>
            <input
              id="agent-import-name"
              value={name}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => {
                setName(event.target.value);
                if (problem) setProblem('');
              }}
            />
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="agent-import-version">
              来源版本
            </label>
            <select
              id="agent-import-version"
              value={version}
              disabled={busy}
              onChange={(event) => setVersion(event.target.value)}
            >
              {versions.map((item) => (
                <option key={item} value={item}>
                  v{item}
                </option>
              ))}
            </select>
            <small>复制后独立修改，不影响全局/内置角色和原版本。</small>
          </div>
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在复制角色…' : ''}
          </p>
          <button
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </button>
          <button type="submit" className="proj-btn primary" disabled={busy}>
            {busy ? '正在复制…' : '复制到工程'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

export function PublishAgentDialog({
  trigger,
  projectId,
  agent,
  onClose,
  onDone,
}: {
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  agent: LibraryAgent;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const globalInput = useRef<HTMLInputElement>(null);
  const [globalId, setGlobalId] = useState(agent.id);
  const [name, setName] = useState(agent.name);
  const [expectedVersion, setExpectedVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: globalInput,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!globalId.trim()) {
      setProblem('请输入全局 ID。');
      globalInput.current?.focus();
      return;
    }
    if (expectedVersion.trim() !== '' && !Number.isSafeInteger(Number(expectedVersion))) {
      setProblem('覆盖版本号需要是非负整数，或留空表示新建全局角色。');
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await libraryApi.publishAgent(projectId, {
        agentId: agent.id,
        version: agent.version,
        globalId: globalId.trim(),
        name: name.trim() || undefined,
        ...(expectedVersion.trim() !== '' ? { expectedVersion: Number(expectedVersion) } : {}),
      });
      await onDone();
      close();
    } catch (error) {
      const code = errorCode(error);
      const current = (error as { currentVersion?: number }).currentVersion;
      const text = describeProjectError(error, 'library');
      if ((code === 'GLOBAL_EXISTS' || code === 'VERSION_CONFLICT') && current != null) {
        setExpectedVersion(String(current));
        setProblem(
          text + ` 已填入当前全局版本 v${current}：修改全局 ID/名称可另存为副本；确认覆盖请再次点击发布。`,
        );
      } else setProblem(text);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="agent-publish-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="agent-publish-title">发布为全局角色</h2>
          <p>
            工程角色 {agent.name} · v{agent.version}
            。发布后其他工程可复制使用；凭据与私人上下文不会随角色发布。
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <div className="proj-field">
            <label className="proj-label" htmlFor="agent-publish-id">
              全局 ID <span className="proj-required">必填</span>
            </label>
            <input
              ref={globalInput}
              id="agent-publish-id"
              value={globalId}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => {
                setGlobalId(event.target.value);
                if (problem) setProblem('');
              }}
            />
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="agent-publish-name">
              全局名称
            </label>
            <input
              id="agent-publish-name"
              value={name}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => {
                setName(event.target.value);
                if (problem) setProblem('');
              }}
            />
          </div>
          <div className="proj-field">
            <label className="proj-label" htmlFor="agent-publish-version">
              覆盖已有全局版本 <small>可选</small>
            </label>
            <input
              id="agent-publish-version"
              type="number"
              min={0}
              value={expectedVersion}
              disabled={busy}
              placeholder="留空表示新建全局角色；冲突后会自动填入当前版本"
              onChange={(event) => setExpectedVersion(event.target.value)}
            />
            <small>
              已有同名全局角色时，填写其当前版本号可覆盖；不想覆盖请修改全局 ID 或名称另存为副本。
            </small>
          </div>
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在发布角色…' : ''}
          </p>
          <button
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </button>
          <button type="submit" className="proj-btn primary" disabled={busy}>
            {busy ? '正在发布…' : '发布到全局'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

export function AgentReferencesDialog({
  trigger,
  projectId,
  agent,
  onClose,
}: {
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  agent: LibraryAgent;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [references, setReferences] = useState<LibraryReference[]>(agent.references);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const { onCancel, requestClose } = useModalDialog({ dialog, trigger, initialFocus: undefined, onClose });

  async function load() {
    setLoading(true);
    setProblem('');
    try {
      setReferences(await libraryApi.agentReferences(projectId, agent.id));
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // Fetch once per opened dialog; retry is available in the footer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, agent.id]);

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="agent-references-title"
      onCancel={onCancel}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="agent-references-title">引用位置</h2>
          <p>
            {agent.name} · {agentScopeLabel(agent.scope)} · v{agent.version}
          </p>
        </header>
        <div className="proj-dialog-body">
          {loading && (
            <p className="proj-hint" role="status">
              正在读取引用位置…
            </p>
          )}
          {problem && (
            <p className="proj-alert" role="alert">
              {problem} 当前显示列表中缓存的引用信息。
            </p>
          )}
          {references.length ? (
            <ul className="lib-ref-list">
              {references.map((reference, index) => (
                <li key={index}>
                  <Icon name="diagram-3" size={13} />
                  <span>{referenceLabel(reference)}</span>
                </li>
              ))}
            </ul>
          ) : (
            !loading && <p className="proj-hint">当前没有被工作流引用。</p>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <button type="button" className="proj-btn" onClick={requestClose}>
            关闭
          </button>
          <button type="button" className="proj-btn" disabled={loading} onClick={() => void load()}>
            重新读取
          </button>
        </footer>
      </div>
    </dialog>
  );
}

export function RemoveAgentDialog({
  trigger,
  projectId,
  agent,
  initialReferences,
  initialMessage,
  replacements,
  onClose,
  onDone,
}: {
  trigger: RefObject<HTMLElement | null>;
  projectId: string;
  agent: LibraryAgent;
  initialReferences: LibraryReference[];
  initialMessage?: string;
  replacements: LibraryAgent[];
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [references, setReferences] = useState<LibraryReference[]>(initialReferences);
  const [loading, setLoading] = useState(false);
  const [replacementId, setReplacementId] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(initialMessage ?? '');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function loadReferences() {
    setLoading(true);
    try {
      const list = await libraryApi.agentReferences(projectId, agent.id);
      setReferences(list);
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!initialReferences.length) void loadReferences();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (references.length && !replacementId) {
      setProblem('该角色仍被引用，请选择替换角色；也可以取消删除。');
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await libraryApi.removeAgent(projectId, agent.id, {
        expectedVersion: agent.version,
        ...(replacementId ? { replacementId } : {}),
      });
      await onDone();
      close();
    } catch (error) {
      const code = errorCode(error);
      const text = describeProjectError(error, 'library');
      setProblem(text);
      if (code === 'AGENT_REFERENCED') {
        try {
          const list = await libraryApi.agentReferences(projectId, agent.id);
          setReferences(list);
        } catch {
          // Keep the previously loaded reference list.
        }
      }
      if (code === 'VERSION_CONFLICT') await onDone();
    } finally {
      setBusy(false);
    }
  }

  const needsReplacement = references.length > 0;
  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="agent-remove-title"
      onCancel={onCancel}
    >
      <form className="proj-dialog-layout" onSubmit={submit} noValidate>
        <header className="proj-dialog-head">
          <h2 id="agent-remove-title">删除工程角色</h2>
          <p>
            {agent.name} · v{agent.version}。只删除工程内的这份角色副本，不影响内置或全局角色。
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          {loading && (
            <p className="proj-hint" role="status">
              正在检查引用位置…
            </p>
          )}
          {needsReplacement ? (
            <>
              <div className="proj-notice">
                <Icon name="exclamation-triangle" size={14} />
                <span>该角色仍被以下工作流节点引用。选择一个替换角色后，这些节点会改用替换角色。</span>
              </div>
              <ul className="lib-ref-list">
                {references.map((reference, index) => (
                  <li key={index}>
                    <Icon name="diagram-3" size={13} />
                    <span>{referenceLabel(reference)}</span>
                  </li>
                ))}
              </ul>
              <div className="proj-field">
                <label className="proj-label" htmlFor="agent-remove-replacement">
                  替换为 <span className="proj-required">必填</span>
                </label>
                {replacements.length ? (
                  <select
                    id="agent-remove-replacement"
                    value={replacementId}
                    disabled={busy}
                    onChange={(event) => {
                      setReplacementId(event.target.value);
                      if (problem) setProblem('');
                    }}
                  >
                    <option value="">选择替换角色…</option>
                    {replacements.map((item) => (
                      <option key={item.scope + ':' + item.id} value={item.id}>
                        {item.name}（{agentScopeLabel(item.scope)} · {item.id}）
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="proj-hint">没有其他可替换的角色。请先复制或创建角色，再删除该角色。</p>
                )}
              </div>
            </>
          ) : (
            <p className="proj-hint">该角色当前没有被工作流引用，删除不会影响现有工作流定义。</p>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在删除角色…' : ''}
          </p>
          <button
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </button>
          <button
            type="submit"
            className="proj-btn danger"
            disabled={busy || loading || (needsReplacement && (!replacementId || !replacements.length))}
          >
            {needsReplacement ? '替换并删除' : '确认删除'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
