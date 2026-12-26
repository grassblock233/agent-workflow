import { useCallback, useEffect, useRef, useState } from 'react';
import type { Resource, Workspace } from '@weave/contracts';
import { request } from '../api/index';
import { notifySuccess } from '../lib/notify';
import { describeProjectError, errorCode } from '../projects/logic';
import { InlineAlert } from '@/components/patterns/inline-alert';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  SkillDetailPane,
  SkillFilterBar,
  SkillListPane,
  type Draft,
  type SkillDetail,
  type SkillList,
  type SkillReferences,
} from './SkillParts';
import {
  SkillDraftSection,
  SkillImpactSection,
  SkillImportSection,
  type SkillImportPreview,
} from './SkillSections';

type Impact = {
  kind: 'disable' | 'delete';
  item: SkillDetail;
  references?: SkillReferences;
};

const projectBase = (id: string) => 'projects/' + encodeURIComponent(id) + '/library/skills';

function skillHeader(id: string) {
  return '---\nname: ' + JSON.stringify(id) + '\n';
}

function renameDraft(draft: Draft, id: string): Draft {
  const header = skillHeader(draft.id);
  // 只同步模板生成的名称，保留用户粘贴的自定义 frontmatter。
  const content = draft.content.startsWith(header)
    ? skillHeader(id) + draft.content.slice(header.length)
    : draft.content;
  return { ...draft, id, content };
}

function skillError(cause: unknown, fallback: 'save' | 'library') {
  const code = errorCode(cause);
  if (code === 'SKILL_DIGEST_CHANGED' || code === 'DIGEST_CHANGED')
    return '技能内容已被外部修改（摘要冲突 409）。草稿已保留；请载入最新正文核对后再保存。';
  if (code === 'RESOURCE_REFERENCED') return '技能仍被角色、工作流或活动运行引用，无法删除；请先解除引用。';
  if (code === 'SKILL_SOURCE_READONLY') return '该来源只读，不能修改或删除；可复制到工程或本机来源后再编辑。';
  if (code === 'SKILL_CONFLICT') return '该来源已存在同名技能，请修改目标名称或来源后重试。';
  if (code === 'SKILL_INVALID') return '请检查 SKILL.md 的元数据和正文。name 必须与名称一致，纯数字名称请加引号。';
  return describeProjectError(cause, fallback);
}

function referenceCount(references: SkillReferences | undefined) {
  if (!references) return 0;
  return (
    (references.roles?.length ?? 0) +
    (references.nodes?.length ?? 0) +
    (references.activeRuns ?? 0)
  );
}

/**
 * 写接口按完整 SKILL.md（含 frontmatter）校验正文，而详情接口返回去掉 frontmatter 的正文。
 * 编辑时用已解析的元数据重建 frontmatter；未知字段由服务端写回时保留。
 */
function skillFileText(detail: SkillDetail) {
  if (/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(detail.content)) return detail.content;
  const meta = (detail.meta ?? {}) as Record<string, unknown>;
  const lines = ['---'];
  lines.push('name: ' + JSON.stringify(String(meta.name ?? detail.id)));
  lines.push(
    'description: ' + JSON.stringify(String(meta.description ?? detail.description ?? '')),
  );
  if (typeof meta.whenToUse === 'string' && meta.whenToUse)
    lines.push('whenToUse: ' + JSON.stringify(meta.whenToUse));
  if (meta.disableModelInvocation === true || meta.modelInvocable === false)
    lines.push('disable-model-invocation: true');
  if (meta.userInvocable === false) lines.push('user-invocable: false');
  lines.push('---', '', detail.content);
  return lines.join('\n');
}

export default function SkillLibrary({ projectId }: { projectId: string }) {
  const [list, setList] = useState<SkillList>();
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('');
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<SkillDetail>();
  const [filePath, setFilePath] = useState('SKILL.md');
  const [fileText, setFileText] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState('');
  const notify = notifySuccess;
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState('');
  const [importTarget, setImportTarget] = useState('project');
  const [importId, setImportId] = useState('');
  const [importPreview, setImportPreview] = useState<SkillImportPreview>();
  const [importChooser, setImportChooser] = useState(false);
  const [references, setReferences] = useState<SkillReferences>();
  const [impact, setImpact] = useState<Impact>();
  const importTrigger = useRef<HTMLButtonElement>(null);
  const reloadRef = useRef<() => Promise<void>>(async () => undefined);
  const selectedRef = useRef<string | undefined>(selected);
  selectedRef.current = selected;
  const busyRef = useRef(false);
  busyRef.current = busy;

  const readReferences = useCallback(
    async (key: string) => {
      try {
        const next = await request<SkillReferences>(
          projectBase(projectId) + '/' + encodeURIComponent(key) + '/references',
        );
        setReferences(next);
        return next;
      } catch {
        setReferences(undefined);
        return undefined;
      }
    },
    [projectId],
  );

  const reload = useCallback(
    async (key?: string) => {
      setError('');
      try {
        const data = await request<SkillList>(projectBase(projectId) + '/scan', {}, 'POST');
        setList(data);
        const current = key ?? selectedRef.current;
        if (current && data.items.some((item) => item.skillKey === current)) {
          const next = await request<SkillDetail>(
            projectBase(projectId) + '/' + encodeURIComponent(current),
          );
          setSelected(current);
          setDetail(next);
          await readReferences(current);
        } else {
          setSelected(undefined);
          setDetail(undefined);
          setReferences(undefined);
        }
      } catch (cause) {
        setError(describeProjectError(cause, 'library'));
      }
    },
    [projectId, readReferences],
  );
  reloadRef.current = () => reload();

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const stream = new EventSource(
      '/api/v1/projects/' + encodeURIComponent(projectId) + '/capability-events',
    );
    // 写入请求进行中时忽略事件驱动的重扫，避免与写后刷新并发；写入完成路径会自行重载。
    const refresh = () => {
      if (busyRef.current) return;
      void reloadRef.current();
    };
    stream.addEventListener('skills.changed', refresh);
    // EventSource 会自动重连；首连已有挂载时的全量加载，断线重连后再重新拉取完整快照。
    let opened = false;
    stream.onopen = () => {
      if (opened) refresh();
      opened = true;
    };
    return () => {
      stream.removeEventListener('skills.changed', refresh);
      stream.onopen = null;
      stream.close();
    };
  }, [projectId]);

  async function choose(key: string) {
    selectedRef.current = key;
    setSelected(key);
    setError('');
    setImpact(undefined);
    setConflict(false);
    setFileText('');
    try {
      const next = await request<SkillDetail>(projectBase(projectId) + '/' + encodeURIComponent(key));
      setDetail(next);
      setFilePath('SKILL.md');
      await readReferences(key);
    } catch (cause) {
      setError(describeProjectError(cause, 'library'));
    }
  }
  async function readFile(path: string) {
    if (!selected) return;
    try {
      const next = await request<{ text: string; path: string }>(
        projectBase(projectId) + '/' + encodeURIComponent(selected) + '/file?path=' + encodeURIComponent(path),
      );
      setFilePath(path);
      setFileText(next.text);
    } catch (cause) {
      setError(describeProjectError(cause, 'library'));
    }
  }
  function startDraft(next: Draft) {
    setConflict(false);
    setError('');
    setImpact(undefined);
    setDraft(next);
  }
  async function saveDraft() {
    if (!draft || busy) return;
    setBusy(true);
    setError('');
    setConflict(false);
    let savedKey: string | undefined = selectedRef.current;
    try {
      if (draft.mode === 'new') {
        const created = await request<SkillDetail>(projectBase(projectId), {
          source: draft.source,
          id: draft.id,
          content: draft.content,
        });
        savedKey = created.skillKey;
        selectedRef.current = created.skillKey;
        setSelected(created.skillKey);
        setDetail(created);
        notify('技能已创建。');
      } else {
        const edited = await request<SkillDetail>(
          projectBase(projectId) + '/' + encodeURIComponent(selectedRef.current ?? ''),
          { expectedDigest: draft.digest, content: draft.content },
          'PUT',
        );
        setDetail(edited);
        notify('技能正文已保存。');
      }
      setDraft(undefined);
      await reload(savedKey);
    } catch (cause) {
      const code = errorCode(cause);
      if (code === 'SKILL_DIGEST_CHANGED' || code === 'DIGEST_CHANGED') setConflict(true);
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function reloadLatest() {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      const latest = await request<SkillDetail>(
        projectBase(projectId) + '/' + encodeURIComponent(selected),
      );
      setDetail(latest);
      setDraft({
        mode: 'edit',
        source: latest.source,
        id: latest.id,
        content: skillFileText(latest),
        digest: latest.digest,
      });
      setConflict(false);
      setFilePath('SKILL.md');
      setFileText('');
      notify('已载入磁盘上的最新正文；请核对后再保存。');
      await readReferences(selected);
      await reload();
    } catch (cause) {
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function setDisabled(item: SkillDetail, disabled: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const rows = await request<Resource<Workspace>[]>('workspaces');
      const workspace = rows.find((row) => row.id === projectId);
      if (!workspace) throw Error('RESOURCE_NOT_FOUND workspaces/' + projectId);
      const next = [...(workspace.value.disabledSkills ?? [])];
      const key = item.source + '/' + item.id;
      const index = next.findIndex((entry) => entry.source + '/' + entry.id === key);
      if (disabled && index < 0) next.push({ source: item.source, id: item.id });
      if (!disabled && index >= 0) next.splice(index, 1);
      await request(
        'workspaces',
        { id: projectId, expectedVersion: workspace.version, value: { ...workspace.value, disabledSkills: next } },
        'POST',
      );
      setImpact(undefined);
      notify(
        disabled
          ? '已禁用该技能：后续加载与资源读取会被拒绝；已发给模型的内容无法收回。'
          : '已恢复该技能。',
      );
      await reload();
    } catch (cause) {
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function askImpact(kind: Impact['kind'], item: SkillDetail) {
    if (busy) return;
    setError('');
    const current = references && detail?.skillKey === item.skillKey ? references : undefined;
    const refs = current ?? (await readReferences(item.skillKey));
    setImpact({ kind, item, ...(refs ? { references: refs } : {}) });
  }
  async function confirmImpact() {
    if (!impact || busy) return;
    if (impact.kind === 'disable') {
      await setDisabled(impact.item, true);
      return;
    }
    if (referenceCount(impact.references) > 0) return;
    setBusy(true);
    setError('');
    try {
      await request(
        projectBase(projectId) + '/' + encodeURIComponent(impact.item.skillKey),
        { expectedDigest: impact.item.digest },
        'DELETE',
      );
      notify('技能已删除。');
      setImpact(undefined);
      setSelected(undefined);
      setDetail(undefined);
      setReferences(undefined);
      setDraft(undefined);
      setFileText('');
      await reload();
    } catch (cause) {
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }

  function clearImportPreview() {
    setImportPreview(undefined);
  }
  async function previewImport() {
    setError('');
    if (!importPath.trim()) {
      setError('请选择本机技能目录或填写 .md 文件路径。');
      return;
    }
    try {
      const preview = await request<SkillImportPreview>(projectBase(projectId) + '/import-preview', {
        path: importPath.trim(),
        targetSource: importTarget,
        ...(importId.trim() ? { targetId: importId.trim() } : {}),
      });
      setImportPreview(preview);
    } catch (cause) {
      setImportPreview(undefined);
      setError(skillError(cause, 'save'));
    }
  }
  async function confirmImport() {
    if (!importPreview || busy) return;
    setBusy(true);
    setError('');
    try {
      const created = await request<SkillDetail>(projectBase(projectId) + '/import', {
        previewId: importPreview.previewId,
        expectedDigest: importPreview.digest,
      });
      notify('技能已导入。');
      setImportOpen(false);
      setImportPreview(undefined);
      setImportPath('');
      setImportId('');
      selectedRef.current = created.skillKey;
      setSelected(created.skillKey);
      setDetail(created);
      setFilePath('SKILL.md');
      setFileText('');
      await reload(created.skillKey);
    } catch (cause) {
      setError(skillError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }

  const items = (list?.items ?? []).filter(
    (item) =>
      (!source || item.source === source) &&
      (!query || item.id.includes(query) || item.description.includes(query)),
  );
  const selectedItem = list?.items.find((item) => item.skillKey === selected);
  const filtered = !!(query.trim() || source);
  const referenced = referenceCount(impact?.references);
  const sources = [...new Set((list?.items ?? []).map((item) => item.source))];
  return (
    <div className="lib-skill-page flex min-w-0 flex-col gap-3 text-[13px] leading-relaxed wrap-anywhere">
      <SkillFilterBar
        query={query}
        source={source}
        sources={sources}
        onQueryChange={setQuery}
        onSourceChange={setSource}
        onReload={() => void reload()}
        onImport={() => {
          setImportOpen((open) => !open);
          setImportPreview(undefined);
        }}
        onNew={() =>
          startDraft({
            mode: 'new',
            source: 'project',
            id: '',
            content: skillHeader('') + 'description: 技能描述\n---\n\n技能正文\n',
          })
        }
      />
      {importOpen && (
        <SkillImportSection
          importPath={importPath}
          importTarget={importTarget}
          importId={importId}
          importPreview={importPreview}
          importChooser={importChooser}
          busy={busy}
          importTrigger={importTrigger}
          onPathChange={(value) => {
            setImportPath(value);
            clearImportPreview();
          }}
          onTargetChange={(value) => {
            setImportTarget(value);
            clearImportPreview();
          }}
          onIdChange={(value) => {
            setImportId(value);
            clearImportPreview();
          }}
          onChooseDirectory={() => setImportChooser(true)}
          onPreview={() => void previewImport()}
          onConfirm={() => void confirmImport()}
          onCloseChooser={() => setImportChooser(false)}
          onSelectDirectory={(selectedPath) => {
            setImportPath(selectedPath);
            setImportPreview(undefined);
          }}
        />
      )}
      {error && (
        <InlineAlert
          tone="destructive"
          action={
            conflict
              ? {
                  label: '重新读取当前内容',
                  onClick: () => void reloadLatest(),
                  disabled: busy,
                }
              : { label: '重试', onClick: () => void reload() }
          }
        >
          {error}
        </InlineAlert>
      )}
      {list && !list.complete && (
        <Alert variant="warning" className="w-fit max-w-full">
          <AlertDescription>部分技能来源不可读，已保留可验证的条目。</AlertDescription>
        </Alert>
      )}
      {list && list.diagnostics.length > 0 && (
        <div className="flex flex-col gap-1">
          {list.diagnostics.map((item, index) => (
            <Alert key={item.code + index} variant="destructive" className="w-fit max-w-full">
              <AlertDescription>
                诊断 {item.code}: {item.message}
              </AlertDescription>
            </Alert>
          ))}
        </div>
      )}
      {impact && (
        <SkillImpactSection
          kind={impact.kind}
          item={impact.item}
          references={impact.references}
          busy={busy}
          referenced={referenced}
          onConfirm={() => void confirmImpact()}
          onCancel={() => setImpact(undefined)}
        />
      )}
      {draft && (
        <SkillDraftSection
          draft={draft}
          conflict={conflict}
          busy={busy}
          onSourceChange={(value) => setDraft({ ...draft, source: value })}
          onNameChange={(value) => setDraft(renameDraft(draft, value))}
          onContentChange={(value) => setDraft({ ...draft, content: value })}
          onSave={() => void saveDraft()}
          onReloadLatest={() => void reloadLatest()}
          onCancel={() => {
            setDraft(undefined);
            setConflict(false);
          }}
        />
      )}
      <div className="lib-skill-layout grid items-start gap-4 max-[900px]:grid-cols-1 min-[901px]:grid-cols-[minmax(240px,26%)_minmax(0,1fr)]">
        <SkillListPane
          list={list}
          items={items}
          filtered={filtered}
          selected={selected}
          onSelect={(key) => void choose(key)}
        />
        <SkillDetailPane
          detail={detail}
          selectedItem={selectedItem}
          references={references}
          filePath={filePath}
          fileText={fileText}
          busy={busy}
          projectId={projectId}
          onEdit={() => {
            if (!detail) return;
            startDraft({
              mode: 'edit',
              source: detail.source,
              id: detail.id,
              content: skillFileText(detail),
              digest: detail.digest,
            });
          }}
          onDisable={() => {
            if (detail) void askImpact('disable', detail);
          }}
          onEnable={() => {
            if (detail) void setDisabled(detail, false);
          }}
          onDelete={() => {
            if (detail) void askImpact('delete', detail);
          }}
          onViewContent={() => void readFile('SKILL.md')}
          onChooseAlternative={(key) => void choose(key)}
          onReadFile={(path) => void readFile(path)}
        />
      </div>
    </div>
  );
}
