import type { RefObject } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import DirectoryDialog from '../projects/DirectoryDialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from '@/components/ui/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import {
  nodeLocationLabel,
  roleScopeLabel,
  type Draft,
  type SkillDetail,
  type SkillReferences,
} from './SkillParts';

export type SkillImportPreview = {
  previewId?: string;
  digest?: string;
  target?: { source?: string; id?: string; path?: string };
  files?: { path: string; bytes: number; binary?: boolean }[];
  bytes?: number;
  issues?: { code: string; message: string }[];
  [key: string]: unknown;
};

/** 导入技能：路径输入内嵌目录按钮，目标来源用 ToggleGroup，预览确认后再写入。 */
export function SkillImportSection({
  importPath,
  importTarget,
  importId,
  importPreview,
  importChooser,
  busy,
  importTrigger,
  onPathChange,
  onTargetChange,
  onIdChange,
  onChooseDirectory,
  onPreview,
  onConfirm,
  onCloseChooser,
  onSelectDirectory,
}: {
  importPath: string;
  importTarget: string;
  importId: string;
  importPreview?: SkillImportPreview;
  importChooser: boolean;
  busy: boolean;
  importTrigger: RefObject<HTMLButtonElement | null>;
  onPathChange: (value: string) => void;
  onTargetChange: (value: string) => void;
  onIdChange: (value: string) => void;
  onChooseDirectory: () => void;
  onPreview: () => void;
  onConfirm: () => void;
  onCloseChooser: () => void;
  onSelectDirectory: (path: string) => void;
}) {
  return (
    <section className="lib-section flex flex-col gap-2" aria-label="导入技能">
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={3} className="text-sm font-semibold">
            导入技能
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <FieldGroup className="gap-3">
            <Field>
              <FieldLabel htmlFor="skill-import-path">本机技能目录或 .md 文件</FieldLabel>
              <InputGroup>
                <InputGroupInput
                  id="skill-import-path"
                  value={importPath}
                  placeholder="/path/to/skill 或 /path/to/SKILL.md"
                  onChange={(event) => onPathChange(event.target.value)}
                />
                <InputGroupAddon align="inline-end" className="pr-1">
                  <Button
                    ref={importTrigger}
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={onChooseDirectory}
                  >
                    选择目录
                  </Button>
                </InputGroupAddon>
              </InputGroup>
            </Field>
            <div className="lib-toolbar flex flex-wrap items-end gap-3">
              <Field className="w-auto">
                <FieldTitle id="skill-import-target-label">目标来源</FieldTitle>
                <ToggleGroup
                  aria-labelledby="skill-import-target-label"
                  multiple={false}
                  value={[importTarget]}
                  onValueChange={(values) => {
                    const next = values[0];
                    if (next) onTargetChange(next);
                  }}
                  size="sm"
                  variant="outline"
                  spacing={2}
                >
                  <ToggleGroupItem value="project">project（工程）</ToggleGroupItem>
                  <ToggleGroupItem value="local">local（本机）</ToggleGroupItem>
                </ToggleGroup>
              </Field>
              <Field className="min-w-40 flex-1">
                <FieldLabel htmlFor="skill-import-id">目标名称（可选）</FieldLabel>
                <Input
                  id="skill-import-id"
                  value={importId}
                  onChange={(event) => onIdChange(event.target.value)}
                />
              </Field>
              <Button type="button" variant="outline" size="sm" onClick={onPreview}>
                预览导入
              </Button>
              {importPreview && (
                <Button type="button" size="sm" disabled={busy} onClick={onConfirm}>
                  确认导入
                </Button>
              )}
            </div>
          </FieldGroup>
          {importPreview && (
            <section
              aria-label="导入预览"
              className="flex flex-col gap-1 text-xs text-muted-foreground"
            >
              <p>
                目标来源 {importPreview.target?.source} · 目标名称 {importPreview.target?.id}
                {importPreview.target?.path ? ' · 写入位置 ' + importPreview.target.path : ''}
              </p>
              <p>
                摘要 {String(importPreview.digest).slice(0, 19)}… · 文件 {importPreview.files?.length ?? 0} ·{' '}
                {importPreview.bytes ?? 0} 字节
              </p>
              {(importPreview.files ?? []).map((file) => (
                <p key={file.path}>
                  {file.path} · {file.bytes} 字节{file.binary ? ' · 二进制' : ''}
                </p>
              ))}
              {(importPreview.issues ?? []).length ? (
                (importPreview.issues ?? []).map((issue, index) => (
                  <Alert key={index} variant="destructive" className="w-fit max-w-full">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertDescription>
                      问题 {issue.code}: {issue.message}
                    </AlertDescription>
                  </Alert>
                ))
              ) : (
                <p>问题：没有阻塞导入的问题。</p>
              )}
            </section>
          )}
        </CardContent>
        {importChooser && (
          <DirectoryDialog
            trigger={importTrigger}
            title="选择技能目录"
            description="浏览本机文件夹，选择包含 SKILL.md 的技能目录；选择后仍需预览并确认导入。"
            confirmLabel="选择此目录"
            confirmingLabel="正在选择目录…"
            onClose={onCloseChooser}
            onSelect={(selectedPath) => {
              onSelectDirectory(selectedPath);
            }}
          />
        )}
      </Card>
    </section>
  );
}

/** 新建/编辑技能草稿：来源、名称与 SKILL.md 正文；冲突时保留草稿并可载入最新正文。 */
export function SkillDraftSection({
  draft,
  conflict,
  busy,
  onSourceChange,
  onNameChange,
  onContentChange,
  onSave,
  onReloadLatest,
  onCancel,
}: {
  draft: Draft;
  conflict: boolean;
  busy: boolean;
  onSourceChange: (value: string) => void;
  onNameChange: (value: string) => void;
  onContentChange: (value: string) => void;
  onSave: () => void;
  onReloadLatest: () => void;
  onCancel: () => void;
}) {
  return (
    <section className="lib-section flex flex-col gap-2" aria-label="技能编辑">
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={3} className="text-sm font-semibold">
            {draft.mode === 'new' ? '新建技能' : '编辑技能'}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <FieldGroup className="gap-3">
            <div className="lib-toolbar flex flex-wrap items-end gap-3">
              <Field className="w-auto">
                <FieldTitle id="skill-draft-source-label">来源</FieldTitle>
                <ToggleGroup
                  aria-labelledby="skill-draft-source-label"
                  multiple={false}
                  disabled={draft.mode === 'edit'}
                  value={[draft.source]}
                  onValueChange={(values) => {
                    const next = values[0];
                    if (next) onSourceChange(next);
                  }}
                  size="sm"
                  variant="outline"
                  spacing={2}
                >
                  <ToggleGroupItem value="project">project（工程）</ToggleGroupItem>
                  <ToggleGroupItem value="local">local（本机）</ToggleGroupItem>
                </ToggleGroup>
              </Field>
              <Field className="min-w-44 flex-1">
                <FieldLabel htmlFor="skill-draft-name">名称</FieldLabel>
                <Input
                  id="skill-draft-name"
                  value={draft.id}
                  disabled={draft.mode === 'edit'}
                  placeholder="code-review"
                  onChange={(event) => onNameChange(event.target.value)}
                />
              </Field>
              {draft.mode === 'edit' && (
                <FieldDescription className="min-w-48 flex-1">
                  {conflict
                    ? '磁盘内容已变化，草稿未覆盖；载入最新正文后可核对再保存。'
                    : '编辑按整包摘要校验；保存期间文件被修改会返回 409 并保留草稿。'}
                </FieldDescription>
              )}
            </div>
            <Field>
              <FieldLabel htmlFor="skill-draft-content">SKILL.md</FieldLabel>
              <Textarea
                id="skill-draft-content"
                rows={14}
                value={draft.content}
                onChange={(event) => onContentChange(event.target.value)}
              />
            </Field>
          </FieldGroup>
        </CardContent>
        <CardFooter className="lib-toolbar flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={onSave}>
            {busy ? '正在保存…' : '保存'}
          </Button>
          {conflict && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={onReloadLatest}
            >
              载入最新正文
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" onClick={onCancel}>
            取消
          </Button>
        </CardFooter>
      </Card>
    </section>
  );
}

/** 禁用/删除技能的影响确认区（保留 section[aria-label] 语义锚点）。 */
export function SkillImpactSection({
  kind,
  item,
  references,
  busy,
  referenced,
  onConfirm,
  onCancel,
}: {
  kind: 'disable' | 'delete';
  item: SkillDetail;
  references?: SkillReferences;
  busy: boolean;
  referenced: number;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const deleting = kind === 'delete';
  return (
    <section
      className="lib-section flex flex-col gap-2"
      aria-label={deleting ? '删除技能确认' : '禁用技能确认'}
    >
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={3} className="text-sm font-semibold">
            {deleting ? '删除技能 ' : '禁用技能 '}
            {item.source}/{item.id}
          </CardTitle>
          <CardDescription>
            {deleting ? (
              '删除仅影响受管来源副本；角色、工作流或活动运行仍在引用时服务端会拒绝删除。'
            ) : (
              <>
                禁用会立即阻止后续加载与资源读取；<strong>已经发给模型的内容无法收回</strong>。当前活动运行按既定快照继续。
              </>
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-1 text-xs text-muted-foreground">
          <p>
            当前工程引用范围：角色 {references?.roles?.length ?? '未知'} · 工作流节点{' '}
            {references?.nodes?.length ?? '未知'} · 活动运行 {references?.activeRuns ?? '未知'}（仅当前工程）
          </p>
          {!references && (
            <Alert variant="warning" className="w-fit max-w-full">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>
                未能读取引用范围；删除将由服务端最终校验，禁用仍会生效。
              </AlertDescription>
            </Alert>
          )}
          {(references?.roles ?? []).map((role) => (
            <p key={role.scope + ':' + role.agentId}>
              受影响角色 {role.name || role.agentId}（{roleScopeLabel(role.scope)}）
            </p>
          ))}
          {(references?.nodes ?? []).map((node, index) => (
            <p key={index}>
              受影响节点 {nodeLocationLabel(node)}
              {node.role ? ' · 角色 ' + (node.role.agentId) + '（' + roleScopeLabel(node.role.scope) + '）' : ''}
            </p>
          ))}
          {(references?.activeRuns ?? 0) > 0 && (
            <p>活动运行 {references?.activeRuns} 个：禁用会阻止新的加载与资源读取。</p>
          )}
          <p className="lib-hint text-xs text-muted-foreground">其他未打开的工程可能仍引用本机共享资源；这里的引用只覆盖当前工程。</p>
        </CardContent>
        <CardFooter className="lib-toolbar flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={deleting ? 'destructive' : 'default'}
            size="sm"
            disabled={busy || (deleting && referenced > 0)}
            onClick={onConfirm}
          >
            {deleting ? '确认删除' : '确认禁用'}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          {deleting && referenced > 0 && (
            <span className="text-xs text-muted-foreground">
              仍有引用，请先解除角色、工作流与活动运行引用后再删除。
            </span>
          )}
        </CardFooter>
      </Card>
    </section>
  );
}
