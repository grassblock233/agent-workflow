import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Catalog, ProjectRun, Workflow } from '@weave/core/public';
import { status } from '../api/index';
import type {
  ContextEntry,
  ContextPreview,
  ContextResource,
  ContextRunSnapshot,
  ContextScope,
} from '../api/projects';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import {
  blankContextSettingsForm,
  contextCompressionBody,
  contextEntryStats,
  contextEntriesSorted,
  contextEntrySourceLabel,
  contextInjectionsForPool,
  contextIssueText,
  contextNodeStats,
  contextPlaceholdersFromWorkflow,
  contextScopeLabel,
  contextSettingsEqual,
  contextSettingsErrors,
  contextSettingsFromNodeConfig,
  contextSettingsFromPool,
  contextSettingsToValue,
  contextWarningText,
  CONTEXT_READ_RULE_OPTIONS,
  CONTEXT_SCOPE_OPTIONS,
  CONTEXT_WRITE_TRIGGER_OPTIONS,
  newContextPoolConfig,
  normalizeWriteTriggers,
  type ContextSettingsForm,
} from './contextLogic';
import { describeProjectError, errorCode, formatDateTime } from './logic';
import { useModalDialog } from './useModalDialog';
import './context.css';

type Props = {
  projectId: string;
  contexts: readonly ContextResource[];
  workflow?: Workflow;
  workflowId?: string;
  catalog?: Catalog;
  preferredPoolId?: string;
  onReloadProject?: () => Promise<unknown> | unknown;
  onOpenRun?: (runId: string) => void;
};

type LocalPlaceholder = { poolId: string; config: Record<string, unknown> };

type PoolItem = {
  id: string;
  resource?: ContextResource;
  config: Record<string, unknown>;
  pending: boolean;
  local: boolean;
  name: string;
  scope: ContextScope;
  capacity: number;
  entries: number;
  chars: number;
  pinned: number;
  over: boolean;
  warning?: string;
};

function buildPools(
  resources: readonly ContextResource[],
  workflow: Workflow | undefined,
  local: readonly LocalPlaceholder[],
): PoolItem[] {
  const byId = new Map<string, PoolItem>();
  for (const resource of resources) {
    const value = resource.value;
    const stats = contextEntryStats(value.entries, value.capacity);
    byId.set(resource.id, {
      id: resource.id,
      resource,
      config: {},
      pending: false,
      local: false,
      name: value.name || resource.id,
      scope: value.scope,
      capacity: value.capacity,
      entries: stats.entries,
      chars: stats.chars,
      pinned: stats.pinned,
      over: stats.over,
      ...(value.warning ? { warning: contextWarningText(value.warning) } : {}),
    });
  }
  const placeholders = [
    ...contextPlaceholdersFromWorkflow(workflow).map((item) => ({ ...item, local: false })),
    ...local.map((item) => ({ poolId: item.poolId, nodeId: '', config: item.config, local: true })),
  ];
  for (const placeholder of placeholders) {
    if (byId.has(placeholder.poolId)) continue;
    const stats = contextNodeStats(placeholder.config, resources);
    byId.set(placeholder.poolId, {
      id: placeholder.poolId,
      config: placeholder.config,
      pending: true,
      local: placeholder.local,
      name: stats.name,
      scope: stats.scope,
      capacity: stats.capacity,
      entries: stats.entries,
      chars: stats.chars,
      pinned: stats.pinned,
      over: stats.over,
      ...(stats.warning ? { warning: stats.warning } : {}),
    });
  }
  return [...byId.values()];
}

function mergeResources(
  current: readonly ContextResource[],
  incoming: readonly ContextResource[],
): ContextResource[] {
  const map = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) {
    const existing = map.get(item.id);
    if (!existing || item.version >= existing.version) map.set(item.id, item);
  }
  return [...map.values()];
}

function estimateText(value: unknown): string {
  if (typeof value === 'number') return value.toLocaleString();
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function ContextClearDialog({
  trigger,
  poolName,
  scope,
  busy,
  problem,
  onCancel,
  onConfirm,
}: {
  trigger: RefObject<HTMLElement | null>;
  poolName: string;
  scope: ContextScope;
  busy: boolean;
  problem: string;
  onCancel: () => void;
  onConfirm: () => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const { onCancel: onCancelEvent, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: cancelRef,
    onClose: onCancel,
    beforeDismiss: () => !busyRef.current,
  });
  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog context-clear-dialog"
      aria-labelledby="context-clear-title"
      onCancel={onCancelEvent}
    >
      <form
        className="proj-dialog-layout"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!busy && (await onConfirm())) close();
        }}
        noValidate
      >
        <header className="proj-dialog-head">
          <h2 id="context-clear-title">清空上下文池</h2>
          <p>确认后会清空该池在指定作用范围内的可见条目；取消不会发送清空请求。</p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
          <dl className="context-clear-summary">
            <div>
              <dt>上下文池</dt>
              <dd>{poolName}</dd>
            </div>
            <div>
              <dt>作用范围</dt>
              <dd>{contextScopeLabel(scope)}</dd>
            </div>
          </dl>
          <p className="proj-hint">
            清空按该池已保存的作用范围执行；如需调整范围，请先保存设置。确认后会移除该池的全部条目，包括固定条目。
          </p>
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在清空上下文池…' : ''}
          </p>
          <button
            ref={cancelRef}
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </button>
          <button type="submit" className="proj-btn danger" disabled={busy}>
            {busy ? '正在清空…' : '确认清空'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

export default function ContextPage({
  projectId,
  contexts,
  workflow,
  workflowId,
  catalog,
  preferredPoolId,
  onReloadProject,
  onOpenRun,
}: Props) {
  const [initial] = useState(() => {
    const pools = buildPools(contexts, workflow, []);
    const selectedId =
      preferredPoolId && pools.some((item) => item.id === preferredPoolId)
        ? preferredPoolId
        : (pools[0]?.id ?? '');
    const item = pools.find((pool) => pool.id === selectedId);
    return {
      selectedId,
      form: item
        ? item.resource
          ? contextSettingsFromPool(item.resource.value, workflowId)
          : contextSettingsFromNodeConfig(item.config, workflowId)
        : blankContextSettingsForm(workflowId ?? ''),
    };
  });
  const [loaded, setLoaded] = useState<ContextResource[]>(() => [...contexts]);
  const [local, setLocal] = useState<LocalPlaceholder[]>([]);
  const [selectedId, setSelectedId] = useState(initial.selectedId);
  const [form, setForm] = useState<ContextSettingsForm>(initial.form);
  const [baseline, setBaseline] = useState<ContextSettingsForm>(initial.form);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [indexError, setIndexError] = useState('');
  const [contextsLoading, setContextsLoading] = useState(true);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [entryBusy, setEntryBusy] = useState('');
  const [newEntryText, setNewEntryText] = useState('');
  const [newEntryPinned, setNewEntryPinned] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [editText, setEditText] = useState('');
  const [editPinned, setEditPinned] = useState(false);
  const [preview, setPreview] = useState<ContextPreview>();
  const [previewError, setPreviewError] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const [compressing, setCompressing] = useState(false);
  const [compressNotice, setCompressNotice] = useState('');
  const [compressWarning, setCompressWarning] = useState('');
  const [compressError, setCompressError] = useState('');
  const [clearTarget, setClearTarget] = useState<{
    poolId: string;
    name: string;
    scope: ContextScope;
  }>();
  const [clearProblem, setClearProblem] = useState('');
  const [clearing, setClearing] = useState(false);
  const clearTrigger = useRef<HTMLButtonElement | null>(null);
  const [runs, setRuns] = useState<ProjectRun[]>();
  const [runsError, setRunsError] = useState('');
  const [runsLoading, setRunsLoading] = useState(true);
  const [runId, setRunId] = useState('');
  const [runToken, setRunToken] = useState(0);
  const [runSnapshot, setRunSnapshot] = useState<ContextRunSnapshot>();
  const [runError, setRunError] = useState('');
  const [runLoading, setRunLoading] = useState(false);

  const poolItems = useMemo(() => buildPools(loaded, workflow, local), [loaded, workflow, local]);
  const selectedItem = poolItems.find((item) => item.id === selectedId);
  const selectedResource = selectedItem?.resource;
  const entries = selectedResource ? contextEntriesSorted(selectedResource.value.entries) : [];
  const dirty = !contextSettingsEqual(form, baseline);
  const models = catalog?.models ?? [];
  const compressionModelMissing =
    !!form.compressionModel && !models.some((model) => model.id === form.compressionModel);
  const stats = selectedItem
    ? {
        entries: selectedItem.entries,
        chars: preview?.chars ?? selectedItem.chars,
        capacity: preview?.capacity ?? selectedItem.capacity,
        pinned: preview?.pinned ?? selectedItem.pinned,
        over: preview?.over ?? selectedItem.over,
        warning: preview?.warning ? contextWarningText(preview.warning) : selectedItem.warning,
      }
    : undefined;
  const injectionGroups = contextInjectionsForPool(runSnapshot?.contextInjections, selectedId);

  const notifyProject = useCallback(async () => {
    try {
      await Promise.resolve(onReloadProject?.());
    } catch {
      // The local pool state is already updated; the parent can be refreshed manually.
    }
  }, [onReloadProject]);

  const refreshPools = useCallback(
    async (signal?: AbortSignal) => {
      setContextsLoading(true);
      try {
        const list = await projects.contexts(projectId, signal);
        if (signal?.aborted) return;
        setLoaded(list);
        setLocal((current) => current.filter((item) => !list.some((row) => row.id === item.poolId)));
        setIndexError('');
      } catch (error) {
        if (!signal?.aborted) setIndexError(describeProjectError(error, 'library'));
      } finally {
        if (!signal?.aborted) setContextsLoading(false);
      }
    },
    [projectId],
  );

  const refreshRuns = useCallback(
    async (signal?: AbortSignal) => {
      setRunsLoading(true);
      setRunsError('');
      try {
        const list = await projects.runs(projectId, signal);
        if (signal?.aborted) return;
        setRuns(list);
        setRunId((current) => (list.some((run) => run.id === current) ? current : (list[0]?.id ?? '')));
        setRunToken((value) => value + 1);
      } catch (error) {
        if (!signal?.aborted) {
          setRunsError(describeProjectError(error, 'library'));
          setRuns([]);
        }
      } finally {
        if (!signal?.aborted) setRunsLoading(false);
      }
    },
    [projectId],
  );

  const applyResource = useCallback((resource: ContextResource) => {
    setLoaded((current) => {
      const existing = current.some((item) => item.id === resource.id);
      return existing
        ? current.map((item) => (item.id === resource.id ? resource : item))
        : [...current, resource];
    });
    setLocal((current) => current.filter((item) => item.poolId !== resource.id));
  }, []);

  useEffect(() => {
    setLoaded((current) => mergeResources(current, contexts));
  }, [contexts]);

  useEffect(() => {
    const controller = new AbortController();
    void refreshPools(controller.signal);
    return () => controller.abort();
  }, [refreshPools]);

  useEffect(() => {
    const controller = new AbortController();
    void refreshRuns(controller.signal);
    return () => controller.abort();
  }, [refreshRuns]);

  useEffect(() => {
    if (selectedId && poolItems.some((item) => item.id === selectedId)) return;
    setSelectedId(poolItems[0]?.id ?? '');
  }, [poolItems, selectedId]);

  useEffect(() => {
    if (!preferredPoolId || dirty || newEntryText || editingId) return;
    if (poolItems.some((item) => item.id === preferredPoolId)) setSelectedId(preferredPoolId);
    // Switch only when the selected graph node changes, not when the user picks a pool manually.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preferredPoolId]);

  useEffect(() => {
    const item = poolItems.find((pool) => pool.id === selectedId);
    if (!item) return;
    const next = item.resource
      ? contextSettingsFromPool(item.resource.value, workflowId)
      : contextSettingsFromNodeConfig(item.config, workflowId);
    setForm(next);
    setBaseline(next);
    setProblem('');
    setNotice('');
    setEditingId(undefined);
    setEditText('');
    setEditPinned(false);
    setNewEntryText('');
    setNewEntryPinned(false);
    setPreview(undefined);
    setPreviewError('');
    setCompressNotice('');
    setCompressWarning('');
    setCompressError('');
    // Only reset the form when the selected pool changes; entry/settings saves keep the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    const current = poolItems.find((pool) => pool.id === selectedId);
    if (!current?.resource) return;
    const controller = new AbortController();
    projects
      .context(projectId, selectedId, controller.signal)
      .then((resource) => {
        if (!controller.signal.aborted) applyResource(resource);
      })
      .catch(() => {
        // The list already holds a usable snapshot; a refresh failure keeps it.
      });
    return () => controller.abort();
    // Refresh the selected pool when switching; entry/settings mutations update state directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, projectId]);

  useEffect(() => {
    if (!selectedId) return;
    const item = poolItems.find((pool) => pool.id === selectedId);
    if (!item) return;
    const next = item.resource
      ? contextSettingsFromPool(item.resource.value, workflowId)
      : contextSettingsFromNodeConfig(item.config, workflowId);
    if (contextSettingsEqual(form, baseline) && !contextSettingsEqual(next, baseline)) {
      setForm(next);
      setBaseline(next);
    }
    // Keep a clean form in sync with external pool updates without discarding local edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedResource?.version, workflowId]);

  useEffect(() => {
    if (!selectedId || !selectedResource) {
      setPreview(undefined);
      setPreviewError('');
      return;
    }
    const controller = new AbortController();
    setPreviewing(true);
    setPreviewError('');
    setPreview(undefined);
    projects
      .contextPreview(projectId, selectedId, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setPreview(next);
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setPreview(undefined);
          setPreviewError(describeProjectError(error, 'library'));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setPreviewing(false);
      });
    return () => controller.abort();
  }, [projectId, selectedId, selectedResource?.version, selectedResource?.value?.updatedAt]);

  useEffect(() => {
    if (!runId) {
      setRunSnapshot(undefined);
      setRunError('');
      setRunLoading(false);
      return;
    }
    const controller = new AbortController();
    setRunLoading(true);
    setRunError('');
    projects
      .run(projectId, runId, controller.signal)
      .then((snapshot) => {
        if (!controller.signal.aborted) setRunSnapshot(snapshot);
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setRunSnapshot(undefined);
          setRunError(describeProjectError(error, 'library'));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setRunLoading(false);
      });
    return () => controller.abort();
  }, [projectId, runId, runToken]);

  function selectPool(id: string) {
    if (id !== selectedId) setSelectedId(id);
  }

  function newPool() {
    const config = newContextPoolConfig();
    const poolId = String(config.poolId);
    setLocal((current) => [...current, { poolId, config }]);
    const next = contextSettingsFromNodeConfig(config, workflowId);
    setForm(next);
    setBaseline(next);
    setSelectedId(poolId);
    setProblem('');
    setNotice('');
  }

  function resetSettings() {
    if (!selectedItem) return;
    const next = selectedItem.resource
      ? contextSettingsFromPool(selectedItem.resource.value, workflowId)
      : contextSettingsFromNodeConfig(selectedItem.config, workflowId);
    setForm(next);
    setBaseline(next);
    setProblem('');
    setNotice('');
  }

  async function ensureResource(): Promise<ContextResource> {
    if (!selectedId) throw Error('请先选择或新建一个上下文池。');
    if (selectedItem?.resource) return selectedItem.resource;
    const errors = contextSettingsErrors(form);
    if (errors.length) throw Error(errors.join(' '));
    const saved = await projects.saveContext(projectId, selectedId, {
      value: contextSettingsToValue(form),
    });
    applyResource(saved);
    return saved;
  }

  async function saveSettings() {
    if (!selectedId || settingsBusy) return;
    const errors = contextSettingsErrors(form);
    if (errors.length) {
      setProblem(errors.join(' '));
      return;
    }
    setSettingsBusy(true);
    setProblem('');
    setNotice('');
    try {
      const existing = selectedItem?.resource;
      const saved = await projects.saveContext(projectId, selectedId, {
        value: contextSettingsToValue(form),
        ...(existing ? { expectedVersion: existing.version } : {}),
      });
      applyResource(saved);
      const next = contextSettingsFromPool(saved.value, workflowId);
      setForm(next);
      setBaseline(next);
      setNotice('上下文池设置已保存。');
      await notifyProject();
    } catch (error) {
      if (errorCode(error) === 'VERSION_CONFLICT') {
        await refreshPools();
        setProblem('版本已发生变化，已刷新上下文池版本；请确认设置后再次保存。');
      } else {
        setProblem(describeProjectError(error, 'library'));
      }
    } finally {
      setSettingsBusy(false);
    }
  }

  async function addEntry() {
    if (!selectedId || entryBusy) return;
    if (!newEntryText.trim()) {
      setProblem('请输入要添加的条目内容。');
      return;
    }
    setEntryBusy('add');
    setProblem('');
    setNotice('');
    try {
      await ensureResource();
      const result = await projects.contextAddEntry(projectId, selectedId, {
        text: newEntryText,
        ...(newEntryPinned ? { pinned: true } : {}),
      });
      applyResource(result.context);
      setNewEntryText('');
      setNewEntryPinned(false);
      setNotice('已添加条目。');
      void notifyProject();
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
    } finally {
      setEntryBusy('');
    }
  }

  function startEdit(entry: ContextEntry) {
    setEditingId(entry.id);
    setEditText(entry.text);
    setEditPinned(entry.pinned === true);
    setProblem('');
    setNotice('');
  }

  function cancelEdit() {
    setEditingId(undefined);
    setEditText('');
    setEditPinned(false);
  }

  async function saveEntry(entry: ContextEntry) {
    if (!selectedId || entryBusy) return;
    if (!editText.trim()) {
      setProblem('条目内容不能为空。');
      return;
    }
    setEntryBusy('edit:' + entry.id);
    setProblem('');
    setNotice('');
    try {
      const result = await projects.contextUpdateEntry(projectId, selectedId, entry.id, {
        text: editText,
        pinned: editPinned,
        expectedVersion: entry.version,
      });
      applyResource(result.context);
      cancelEdit();
      setNotice('已更新条目。');
      void notifyProject();
    } catch (error) {
      if (errorCode(error) === 'VERSION_CONFLICT') {
        await refreshPools();
        cancelEdit();
        setProblem('条目已被其他操作修改，已刷新列表；请重新编辑。');
      } else {
        setProblem(describeProjectError(error, 'library'));
      }
    } finally {
      setEntryBusy('');
    }
  }

  async function deleteEntry(entry: ContextEntry) {
    if (!selectedId || entryBusy) return;
    setEntryBusy('delete:' + entry.id);
    setProblem('');
    setNotice('');
    try {
      const result = await projects.contextDeleteEntry(projectId, selectedId, entry.id, entry.version);
      applyResource(result.context);
      if (editingId === entry.id) cancelEdit();
      setNotice('已删除条目。');
      void notifyProject();
    } catch (error) {
      if (errorCode(error) === 'VERSION_CONFLICT') {
        await refreshPools();
        cancelEdit();
        setProblem('条目版本已发生变化，已刷新列表，请重试。');
      } else {
        setProblem(describeProjectError(error, 'library'));
      }
    } finally {
      setEntryBusy('');
    }
  }

  function openClear() {
    if (!selectedResource) return;
    setClearProblem('');
    setClearTarget({
      poolId: selectedId,
      name: selectedResource.value.name || selectedItem?.name || selectedId,
      scope: selectedResource.value.scope,
    });
  }

  async function confirmClear() {
    if (!clearTarget || clearing) return false;
    setClearing(true);
    setClearProblem('');
    try {
      const result = await projects.clearContext(projectId, clearTarget.poolId, {
        confirm: true,
        scope: clearTarget.scope,
      });
      applyResource(result.context);
      cancelEdit();
      setNotice('已清空上下文池条目。');
      void notifyProject();
      return true;
    } catch (error) {
      if (errorCode(error) === 'VERSION_CONFLICT') {
        await refreshPools();
        setClearProblem('版本已发生变化，已刷新列表；请确认后重试。');
      } else {
        setClearProblem(describeProjectError(error, 'library'));
      }
      return false;
    } finally {
      setClearing(false);
    }
  }

  async function previewCapacity() {
    if (!selectedId || previewing) return;
    setPreviewing(true);
    setPreviewError('');
    setProblem('');
    try {
      await ensureResource();
      const next = await projects.contextPreview(projectId, selectedId);
      setPreview(next);
      setNotice('容量预览已更新。');
    } catch (error) {
      setPreviewError(describeProjectError(error, 'library'));
    } finally {
      setPreviewing(false);
    }
  }

  async function compressPool() {
    if (!selectedId || compressing) return;
    setCompressing(true);
    setProblem('');
    setCompressNotice('');
    setCompressWarning('');
    setCompressError('');
    try {
      await ensureResource();
      const result = await projects.contextCompress(projectId, selectedId, contextCompressionBody(form));
      applyResource(result.context);
      if (!result.compressed) {
        if (result.message === 'NO_COMPRESSIBLE_ENTRIES') {
          setCompressWarning(
            [
              contextIssueText('NO_COMPRESSIBLE_ENTRIES'),
              result.warning ? contextWarningText(result.warning) : '',
            ]
              .filter(Boolean)
              .join(' '),
          );
        } else {
          const detail = contextIssueText(result.message || result.warning || '');
          setCompressError(
            /原文已保留/.test(detail) ? detail : '压缩失败，原文已保留。' + (detail ? ' ' + detail : ''),
          );
          if (result.warning && result.warning !== 'COMPRESSION_FAILED')
            setCompressWarning(contextWarningText(result.warning) ?? result.warning);
        }
      } else {
        const removed = Array.isArray(result.removed) ? result.removed.length : 0;
        setCompressNotice(
          '压缩完成' +
            (result.summary ? '，已生成摘要' : '') +
            (removed ? `，替换了 ${removed} 条记录` : '') +
            '。',
        );
        if (result.warning) setCompressWarning(contextWarningText(result.warning) ?? result.warning);
      }
      setNotice('上下文池已更新。');
      void notifyProject();
    } catch (error) {
      const detail = describeProjectError(error, 'library');
      setCompressError(/原文/.test(detail) ? detail : '压缩未完成，原文已保留。' + detail);
    } finally {
      setCompressing(false);
    }
  }

  function toggleWrite(trigger: string, checked: boolean) {
    setForm((current) => ({
      ...current,
      write: normalizeWriteTriggers(
        checked ? [...current.write, trigger] : current.write.filter((item) => item !== trigger),
      ),
    }));
    if (problem) setProblem('');
  }

  return (
    <div className="context-page">
      <header className="context-page-head">
        <h3>上下文池</h3>
        <div className="context-page-actions">
          <button
            type="button"
            className="context-icon-btn"
            aria-label="刷新上下文池"
            title="刷新上下文池"
            onClick={() => void refreshPools()}
          >
            <Icon name="arrow-clockwise" size={13} />
          </button>
          <button
            type="button"
            className="proj-btn primary"
            disabled={settingsBusy || previewing || compressing || entryBusy !== ''}
            onClick={newPool}
          >
            <Icon name="plus-lg" size={12} /> 新建上下文池
          </button>
        </div>
      </header>
      {indexError && (
        <div className="proj-alert" role="alert">
          <span>读取上下文池失败：{indexError}</span>
          <button type="button" className="proj-btn" onClick={() => void refreshPools()}>
            重试
          </button>
        </div>
      )}
      {problem && (
        <p className="proj-alert" role="alert">
          {problem}
        </p>
      )}
      {notice && (
        <p className="proj-notice" role="status">
          <Icon name="check-lg" size={12} /> {notice}
        </p>
      )}

      {contextsLoading && !poolItems.length && !indexError ? (
        <p className="proj-hint" role="status">
          正在读取上下文池…
        </p>
      ) : poolItems.length ? (
        <div className="context-pool-list" role="group" aria-label="上下文池列表">
          {poolItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={'context-pool' + (item.id === selectedId ? ' is-selected' : '')}
              aria-pressed={item.id === selectedId}
              onClick={() => selectPool(item.id)}
            >
              <span className="context-pool-title">
                <strong>{item.name}</strong>
                <span className="proj-badge">{contextScopeLabel(item.scope)}</span>
                {item.resource ? (
                  <small>v{item.resource.version}</small>
                ) : (
                  <span className="proj-badge warn">待保存</span>
                )}
              </span>
              <small>
                {item.entries} 条 · {item.chars}/{item.capacity} 字
              </small>
              {(item.warning || item.over) && (
                <small className="context-pool-warning" title={item.warning || '超出容量'}>
                  ⚠ {item.warning || '超出容量'}
                </small>
              )}
            </button>
          ))}
        </div>
      ) : (
        <div className="context-empty">
          <Icon name="collection" size={18} />
          <p>
            还没有上下文池。可在画布添加“上下文池”节点，或在这里新建一个工程上下文池。保存工作流后会自动创建节点对应的池资源。
          </p>
          <button
            type="button"
            className="proj-btn primary"
            disabled={settingsBusy || previewing || compressing || entryBusy !== ''}
            onClick={newPool}
          >
            <Icon name="plus-lg" size={12} /> 新建上下文池
          </button>
        </div>
      )}

      {selectedItem && (
        <>
          <section className="context-section context-summary" aria-label="当前上下文池">
            <header className="context-summary-head">
              <strong>{selectedItem.name}</strong>
              <span className="proj-badge">{contextScopeLabel(selectedItem.scope)}</span>
              {selectedResource ? (
                <small>v{selectedResource.version}</small>
              ) : (
                <span className="proj-badge warn">待保存到工程</span>
              )}
            </header>
            {selectedItem.pending && (
              <p className="proj-hint">
                {selectedItem.local
                  ? '保存设置或添加条目后，将创建工程上下文池。'
                  : '这个上下文池来自当前工作流节点。保存设置或添加条目后将创建工程资源，已有资源不会被覆盖。'}
              </p>
            )}
            {(selectedItem.warning || selectedItem.over) && (
              <p className="proj-alert" role="status">
                {selectedItem.warning || '当前内容已超出容量，请在压缩区压缩或调整容量。'}
              </p>
            )}
          </section>

          <section className="context-section" aria-labelledby="context-settings-title">
            <header className="context-section-head">
              <h4 id="context-settings-title">池设置</h4>
              {dirty && <small className="context-dirty">有未保存的设置更改</small>}
            </header>
            <label className="context-field">
              <span>名称</span>
              <input
                aria-label="名称"
                value={form.name}
                disabled={settingsBusy}
                autoComplete="off"
                placeholder="上下文池名称"
                onChange={(event) => {
                  setForm((current) => ({ ...current, name: event.target.value }));
                  if (problem) setProblem('');
                }}
              />
            </label>
            <label className="context-field">
              <span>说明</span>
              <input
                aria-label="说明"
                value={form.description}
                disabled={settingsBusy}
                autoComplete="off"
                placeholder="这个上下文池保存什么，以及谁可以使用"
                onChange={(event) =>
                  setForm((current) => ({ ...current, description: event.target.value }))
                }
              />
            </label>
            <div className="context-field-row">
              <label className="context-field">
                <span>作用范围</span>
                <select
                  aria-label="作用范围"
                  value={form.scope}
                  disabled={settingsBusy}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      scope: event.target.value as ContextScope,
                      workflowId:
                        current.workflowId || (event.target.value === 'workflow' ? (workflowId ?? '') : ''),
                    }))
                  }
                >
                  {CONTEXT_SCOPE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="context-field context-capacity-field">
                <span>容量</span>
                <input
                  aria-label="容量"
                  type="number"
                  min={1}
                  step={1}
                  value={form.capacity}
                  disabled={settingsBusy}
                  onChange={(event) => setForm((current) => ({ ...current, capacity: event.target.value }))}
                />
              </label>
            </div>
            <small className="context-hint">
              {CONTEXT_SCOPE_OPTIONS.find((option) => option.value === form.scope)?.description}
              {form.scope === 'workflow' && ` 绑定工作流：${form.workflowId || workflowId || '未绑定'}。`}
              容量单位为字符。
            </small>
            <label className="context-field">
              <span>初始内容</span>
              <textarea
                aria-label="初始内容"
                rows={3}
                value={form.initial}
                disabled={settingsBusy}
                placeholder="新建池时的初始内容；留空表示无初始内容"
                onChange={(event) => setForm((current) => ({ ...current, initial: event.target.value }))}
              />
            </label>
            <small className="context-hint">
              {selectedItem.pending
                ? '保存新建的上下文池时，初始内容会生成第一条初始条目。'
                : '初始内容用于新建池时生成初始条目；已有池的条目请在上方“条目”中增改。'}
            </small>
            <label className="context-field">
              <span>自动读取</span>
              <select
                aria-label="自动读取"
                value={form.read}
                disabled={settingsBusy}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    read: event.target.value as ContextSettingsForm['read'],
                  }))
                }
              >
                {CONTEXT_READ_RULE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <small className="context-hint">
              {CONTEXT_READ_RULE_OPTIONS.find((option) => option.value === form.read)?.description}
            </small>
            <fieldset className="context-write">
              <legend>自动写入</legend>
              <div className="context-write-grid">
                {CONTEXT_WRITE_TRIGGER_OPTIONS.map((option) => (
                  <label className="context-check" key={option.value}>
                    <input
                      type="checkbox"
                      checked={form.write.includes(option.value)}
                      disabled={settingsBusy}
                      onChange={(event) => toggleWrite(option.value, event.target.checked)}
                    />
                    {option.label}
                  </label>
                ))}
              </div>
              <small className="context-hint">自动写入不会唤醒整张图；按权限与实际触发情况写入条目。</small>
            </fieldset>
            <div className="context-field-row">
              <label className="context-field">
                <span>压缩模型</span>
                <select
                  aria-label="压缩模型"
                  value={form.compressionModel}
                  disabled={settingsBusy}
                  onChange={(event) =>
                    setForm((current) => ({ ...current, compressionModel: event.target.value }))
                  }
                >
                  <option value="">使用工程默认模型</option>
                  {models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.value.name || model.id}
                    </option>
                  ))}
                  {compressionModelMissing && (
                    <option value={form.compressionModel}>
                      {form.compressionModel}（当前模型库不可用）
                    </option>
                  )}
                </select>
              </label>
            </div>
            <label className="context-field">
              <span>压缩提示词</span>
              <textarea
                aria-label="压缩提示词"
                rows={2}
                value={form.compressionPrompt}
                disabled={settingsBusy}
                placeholder="可选；留空使用默认压缩提示词"
                onChange={(event) =>
                  setForm((current) => ({ ...current, compressionPrompt: event.target.value }))
                }
              />
            </label>
            <div className="context-form-actions">
              <button
                type="button"
                className="proj-btn"
                disabled={settingsBusy || previewing || compressing}
                onClick={resetSettings}
              >
                重置
              </button>
              <button
                type="button"
                className="proj-btn primary"
                disabled={settingsBusy || previewing || compressing}
                onClick={() => void saveSettings()}
              >
                {settingsBusy ? '正在保存…' : '保存设置'}
              </button>
            </div>
          </section>

          <section className="context-section" aria-labelledby="context-entries-title">
            <header className="context-section-head">
              <h4 id="context-entries-title">条目（{entries.length}）</h4>
              <button
                ref={clearTrigger}
                type="button"
                className="proj-btn danger"
                disabled={!selectedResource || clearing || settingsBusy || entryBusy !== ''}
                title={
                  selectedResource
                    ? '清空这个上下文池的可见条目'
                    : '尚未创建工程资源；保存设置或添加条目后再清空'
                }
                onClick={openClear}
              >
                <Icon name="trash3" size={12} /> 清空
              </button>
            </header>
            <div className="context-add-entry">
              <label className="context-field">
                <span>手动添加条目</span>
                <textarea
                  aria-label="手动添加条目"
                  rows={2}
                  value={newEntryText}
                  disabled={entryBusy !== '' || settingsBusy}
                  placeholder="输入要加入上下文池的文本…"
                  onChange={(event) => {
                    setNewEntryText(event.target.value);
                    if (problem) setProblem('');
                  }}
                />
              </label>
              <div className="context-add-actions">
                <label className="context-check">
                  <input
                    type="checkbox"
                    checked={newEntryPinned}
                    disabled={entryBusy !== '' || settingsBusy}
                    onChange={(event) => setNewEntryPinned(event.target.checked)}
                  />
                  固定
                </label>
                <button
                  type="button"
                  className="proj-btn primary"
                  disabled={entryBusy !== '' || settingsBusy || !newEntryText.trim()}
                  onClick={() => void addEntry()}
                >
                  {entryBusy === 'add' ? '正在添加…' : '添加条目'}
                </button>
              </div>
            </div>
            {entries.length ? (
              <div className="context-entry-list">
                {entries.map((entry) => {
                  const editing = editingId === entry.id;
                  return (
                    <article className={'context-entry' + (editing ? ' is-editing' : '')} key={entry.id}>
                      <header>
                        <span className="proj-badge">{contextEntrySourceLabel(entry.source)}</span>
                        {entry.pinned === true && <span className="proj-badge">固定</span>}
                        <code className="lib-code">v{entry.version}</code>
                        <small>{entry.writer || '未知写入者'}</small>
                        <small title={entry.updatedAt ?? entry.createdAt}>
                          {formatDateTime(entry.createdAt)}
                        </small>
                        {entry.updatedAt && entry.updatedAt !== entry.createdAt && (
                          <small>更新于 {formatDateTime(entry.updatedAt)}</small>
                        )}
                        {entry.key && <small>key：{entry.key}</small>}
                      </header>
                      {editing ? (
                        <>
                          <label className="context-field">
                            <span>编辑条目</span>
                            <textarea
                              aria-label="编辑条目"
                              rows={3}
                              value={editText}
                              disabled={entryBusy !== ''}
                              onChange={(event) => setEditText(event.target.value)}
                            />
                          </label>
                          <div className="context-entry-actions">
                            <label className="context-check">
                              <input
                                type="checkbox"
                                checked={editPinned}
                                disabled={entryBusy !== ''}
                                onChange={(event) => setEditPinned(event.target.checked)}
                              />
                              固定
                            </label>
                            <button
                              type="button"
                              className="proj-btn"
                              disabled={entryBusy !== ''}
                              onClick={cancelEdit}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="proj-btn primary"
                              disabled={entryBusy !== '' || !editText.trim()}
                              onClick={() => void saveEntry(entry)}
                            >
                              {entryBusy === 'edit:' + entry.id ? '正在保存…' : '保存'}
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <p className="context-entry-text">{entry.text}</p>
                          <div className="context-entry-actions">
                            <button
                              type="button"
                              className="proj-btn"
                              disabled={entryBusy !== '' || settingsBusy}
                              onClick={() => startEdit(entry)}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="proj-btn danger"
                              disabled={entryBusy !== '' || settingsBusy}
                              onClick={() => void deleteEntry(entry)}
                            >
                              {entryBusy === 'delete:' + entry.id ? '正在删除…' : '删除'}
                            </button>
                          </div>
                        </>
                      )}
                    </article>
                  );
                })}
              </div>
            ) : (
              <p className="proj-hint">
                暂无条目。保存工作流后，规则触发的写入与手动添加的内容会显示在这里。
              </p>
            )}
          </section>

          <section className="context-section" aria-labelledby="context-capacity-title">
            <header className="context-section-head">
              <h4 id="context-capacity-title">容量与压缩</h4>
              {previewing && <small className="context-hint">正在更新容量预览…</small>}
            </header>
            {stats && (
              <dl className="context-stats">
                <div>
                  <dt>当前内容</dt>
                  <dd>
                    {stats.entries} 条 · {stats.chars}/{stats.capacity} 字
                  </dd>
                </div>
                <div>
                  <dt>估算 Token</dt>
                  <dd>{preview ? preview.estimatedTokens : '—（尚未预览）'}</dd>
                </div>
                <div>
                  <dt>固定条目</dt>
                  <dd>{stats.pinned}</dd>
                </div>
                <div>
                  <dt>可压缩</dt>
                  <dd>{preview ? preview.compressible : '—'}</dd>
                </div>
              </dl>
            )}
            {previewError && (
              <p className="proj-hint" role="status">
                容量预览不可用：{previewError}
              </p>
            )}
            {stats?.warning && (
              <p className="proj-alert" role="status">
                {stats.warning}
              </p>
            )}
            {stats?.over && !stats.warning && (
              <p className="proj-alert" role="status">
                当前内容已超出容量；可压缩或调整容量。
              </p>
            )}
            <div className="context-form-actions">
              <button
                type="button"
                className="proj-btn"
                disabled={previewing || compressing || settingsBusy}
                onClick={() => void previewCapacity()}
              >
                {previewing ? '正在预览…' : '压缩预览'}
              </button>
              <button
                type="button"
                className="proj-btn"
                disabled={previewing || compressing || settingsBusy}
                onClick={() => void compressPool()}
              >
                {compressing ? '正在压缩…' : '立即压缩'}
              </button>
            </div>
            {compressNotice && (
              <p className="proj-notice" role="status">
                <Icon name="check-lg" size={12} /> {compressNotice}
              </p>
            )}
            {compressWarning && (
              <p className="proj-alert" role="status">
                {compressWarning}
              </p>
            )}
            {compressError && (
              <p className="proj-alert" role="alert">
                {compressError}
              </p>
            )}
            <p className="proj-hint">
              压缩使用当前表单里的“压缩模型”和“压缩提示词”；失败时原文会保留，可继续查看或手动编辑条目。
            </p>
          </section>

          <section className="context-section" aria-labelledby="context-injections-title">
            <header className="context-section-head">
              <h4 id="context-injections-title">实际注入</h4>
              <button
                type="button"
                className="proj-btn"
                disabled={runsLoading}
                onClick={() => void refreshRuns()}
              >
                {runsLoading ? '正在读取…' : '刷新运行'}
              </button>
            </header>
            {runsError && (
              <p className="proj-alert" role="alert">
                读取运行记录失败：{runsError}
              </p>
            )}
            {!runsError && runsLoading && !runs && (
              <p className="proj-hint" role="status">
                正在读取运行记录…
              </p>
            )}
            {!runsError && runs && !runs.length && (
              <p className="proj-hint">这个工程还没有运行记录；启动一次运行后，这里会显示实际注入内容。</p>
            )}
            {!!runs?.length && (
              <>
                <label className="context-field">
                  <span>运行记录</span>
                  <select
                    aria-label="运行记录"
                    value={runId}
                    disabled={runLoading}
                    onChange={(event) => setRunId(event.target.value)}
                  >
                    {runs.map((run) => (
                      <option key={run.id} value={run.id}>
                        {run.title || '未命名运行'} · {status(run.status)} · {formatDateTime(run.createdAt)}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="context-run-actions">
                  {runId && onOpenRun && (
                    <button type="button" className="proj-btn" onClick={() => onOpenRun(runId)}>
                      打开运行
                    </button>
                  )}
                  {runLoading && <small className="context-hint">正在读取运行快照…</small>}
                </div>
                {runError && (
                  <p className="proj-alert" role="alert">
                    读取运行快照失败：{runError}
                  </p>
                )}
                {!runError && !runLoading && runSnapshot && (
                  <>
                    {injectionGroups.length ? (
                      <div className="context-injection-list">
                        {injectionGroups.map((group) => (
                          <article className="context-injection" key={group.key}>
                            <header>
                              <strong>请求 {group.requestId || '—'}</strong>
                              <span className="proj-badge">{group.agent || '未知 Agent'}</span>
                              <small>步骤 {group.step}</small>
                              {group.at && <small>{formatDateTime(group.at)}</small>}
                              {group.estimate !== undefined && (
                                <small>估算 {estimateText(group.estimate)}</small>
                              )}
                            </header>
                            {group.texts.map((text, index) => (
                              <pre key={index}>{text}</pre>
                            ))}
                          </article>
                        ))}
                      </div>
                    ) : (
                      <p className="proj-hint">
                        这次运行没有此上下文池的注入记录；可能是关闭了自动读取、本池为只写/仅主动读取，或运行早于注入记录功能。
                      </p>
                    )}
                  </>
                )}
              </>
            )}
          </section>
        </>
      )}

      {clearTarget && (
        <ContextClearDialog
          trigger={clearTrigger}
          poolName={clearTarget.name}
          scope={clearTarget.scope}
          busy={clearing}
          problem={clearProblem}
          onCancel={() => setClearTarget(undefined)}
          onConfirm={confirmClear}
        />
      )}
    </div>
  );
}
