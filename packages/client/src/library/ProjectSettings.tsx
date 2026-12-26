import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Catalog, MovePreview, ProjectInfo } from '@weave/contracts';
import { FolderOpenIcon, ShieldCheckIcon, TriangleAlertIcon } from 'lucide-react';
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
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { notifyError, notifySuccess } from '../lib/notify';
import { request } from '../api/index';
import { projects } from '../api/projects';
import {
  desktopBridge,
  pickDesktopDirectory,
  revealDesktopProject,
  revealError,
} from '../desktop/bridge';
import DirectoryDialog from '../projects/DirectoryDialog';
import { describeProjectError } from '../projects/logic';

type Props = {
  projectId: string;
  project: ProjectInfo;
  catalog?: Catalog;
  tools?: string[];
  onProjectUpdate: (project: ProjectInfo) => void;
  onReloadProject: () => Promise<ProjectInfo>;
  onReloadResources: () => Promise<void> | void;
};

const grantOptions = [
  { value: 'allow', label: '自动执行' },
  { value: 'ask', label: '每次询问' },
  { value: 'deny', label: '禁止' },
];

export default function ProjectSettings({
  projectId,
  project,
  catalog,
  tools,
  onProjectUpdate,
  onReloadProject,
  onReloadResources,
}: Props) {
  const [name, setName] = useState(project.name);
  const [nameBusy, setNameBusy] = useState(false);
  const notify = notifySuccess;
  const report = notifyError;
  const [nameError, setNameError] = useState('');
  const workspace = catalog?.workspaces.find((row) => row.id === projectId);
  const [grants, setGrants] = useState<Record<string, string>>(() => ({
    ...(workspace?.value.grants ?? {}),
  }));
  const [workspaceWrite, setWorkspaceWrite] = useState(() => workspace?.value.write !== false);
  const [grantsBusy, setGrantsBusy] = useState(false);
  const [movePreview, setMovePreview] = useState<MovePreview>();
  const [moveError, setMoveError] = useState('');
  const [moveChooser, setMoveChooser] = useState(false);
  const [moveFallback, setMoveFallback] = useState(false);
  const [moveBusy, setMoveBusy] = useState(false);
  const pendingPreview = useRef<MovePreview | null>(null);
  const desktop = desktopBridge() !== undefined;

  useEffect(() => {
    setName(project.name);
  }, [project.name]);

  useEffect(() => {
    if (!workspace) return;
    setGrants({ ...(workspace.value.grants ?? {}) });
    setWorkspaceWrite(workspace.value.write !== false);
  }, [workspace?.id, workspace?.version]);

  async function rename(event: FormEvent) {
    event.preventDefault();
    if (nameBusy) return;
    if (!name.trim()) {
      setNameError('请输入工程名称。');
      return;
    }
    setNameBusy(true);
    setNameError('');
    try {
      const updated = await projects.update(projectId, { name: name.trim() });
      onProjectUpdate(updated);
      notify('工程已重命名为“' + updated.name + '”。');
    } catch (failure) {
      report(describeProjectError(failure, 'library'));
    } finally {
      setNameBusy(false);
    }
  }

  async function revealProject() {
    const result = await revealDesktopProject(projectId);
    if (result.ok) notify('已在文件管理器中显示工程目录。');
    else
      report(result.code === 'UNAVAILABLE' ? result.message : revealError(result.code));
  }

  function openPreview(preview: MovePreview) {
    setMoveError('');
    setMovePreview(preview);
  }

  async function startMove(): Promise<void> {
    setMovePreview(undefined);
    setMoveError('');
    pendingPreview.current = null;
    const bridge = desktopBridge();
    if (!bridge) {
      setMoveFallback(false);
      setMoveChooser(true);
      return;
    }
    const choice = await pickDesktopDirectory('move-project', project.path, bridge);
    if (choice.status === 'cancelled') return;
    if (choice.status === 'selected') {
      try {
        openPreview(await projects.movePreview(projectId, choice.path));
      } catch (error) {
        report(describeProjectError(error, 'move'));
      }
      return;
    }
    // 原生选择器不可用时回退页面内目录选择，并提示当前选择方式。
    setMoveFallback(true);
    setMoveChooser(true);
  }

  async function chooseMoveDirectory(path: string): Promise<void> {
    // 预览失败时抛给 DirectoryDialog 在目录选择器内展示并保留当前目录；成功则写入待确认预览，
    // 等目录选择器退出动画结束后再打开迁移确认框，避免两个模态框叠加。
    pendingPreview.current = await projects.movePreview(projectId, path);
  }

  async function confirmMove(): Promise<void> {
    if (!movePreview || moveBusy) return;
    setMoveBusy(true);
    setMoveError('');
    try {
      const updated = await projects.move(projectId, {
        path: movePreview.to,
        expectedVersion: project.workspaceVersion,
      });
      setMovePreview(undefined);
      notify(`工程已迁移到 ${updated.path}；原目录保留 .weave.bak 备份。`);
      onProjectUpdate(updated);
      await onReloadProject().catch(() => undefined);
    } catch (error) {
      // Keep the confirmation open so the error is visible and the user can retry or cancel.
      setMoveError(describeProjectError(error, 'move'));
    } finally {
      setMoveBusy(false);
    }
  }

  async function saveGrants(event: FormEvent) {
    event.preventDefault();
    if (grantsBusy || !workspace) return;
    setGrantsBusy(true);
    try {
      await request('workspaces', {
        id: projectId,
        value: {
          name: workspace.value.name,
          path: workspace.value.path,
          grants,
          write: workspaceWrite,
        },
        expectedVersion: workspace.version,
      });
      await onReloadResources();
      notify('工具授权已保存；新请求按当前授权检查，已提交的等待仍需再次核对。');
    } catch (failure) {
      report(describeProjectError(failure, 'save'));
    } finally {
      setGrantsBusy(false);
    }
  }

  const grantNames = tools ?? Object.keys(grants);

  return (
    <div className="project-settings flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2} className="text-base font-semibold">
            名称与位置
          </CardTitle>
          <CardDescription>修改工程名称或迁移工程目录；迁移前会列出保留内容与需重新确认授权的事项。</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <form onSubmit={rename} noValidate>
            <FieldGroup className="gap-3">
              <Field
                data-invalid={nameError ? true : undefined}
                data-disabled={nameBusy ? true : undefined}
              >
                <FieldLabel htmlFor="project-settings-name">工程名称</FieldLabel>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    id="project-settings-name"
                    className="min-w-48 flex-1 basis-60"
                    value={name}
                    disabled={nameBusy}
                    autoComplete="off"
                    aria-invalid={nameError ? true : undefined}
                    aria-describedby={nameError ? 'project-settings-name-error' : undefined}
                    onChange={(event) => {
                      setName(event.target.value);
                      if (nameError) setNameError('');
                    }}
                  />
                  <Button
                    type="submit"
                    disabled={nameBusy || name.trim() === project.name}
                  >
                    {nameBusy && <Spinner data-icon="inline-start" aria-hidden="true" />}
                    {nameBusy ? '正在保存…' : '保存名称'}
                  </Button>
                </div>
                {nameError && (
                  <FieldError id="project-settings-name-error">{nameError}</FieldError>
                )}
              </Field>
            </FieldGroup>
          </form>
          <dl className="flex flex-col gap-1.5">
            <dt className="text-xs text-muted-foreground">路径</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <code className="rounded-md bg-muted px-2 py-1 font-mono text-xs wrap-anywhere">
                {project.path}
              </code>
              {desktop && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  title="在系统文件管理器中打开已核验的工程目录"
                  onClick={() => void revealProject()}
                >
                  <FolderOpenIcon data-icon="inline-start" aria-hidden="true" />
                  在文件管理器中显示
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                title="选择新的工程目录；迁移前会列出保留内容与需重新授权的项"
                disabled={moveBusy}
                onClick={() => void startMove()}
              >
                <FolderOpenIcon data-icon="inline-start" aria-hidden="true" />
                迁移工程目录…
              </Button>
            </dd>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2} className="flex items-center gap-1.5 text-base font-semibold">
            <ShieldCheckIcon aria-hidden="true" className="size-4 text-primary" />
            工具与授权
          </CardTitle>
          <CardDescription>
            授权仅在本机当前目录生效，迁移后需重新确认。Shell 直接在本机运行，请谨慎授权。
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!workspace ? (
            <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner aria-hidden="true" />正在读取工作区授权…
            </div>
          ) : (
            <form
              id="project-grants-form"
              onSubmit={(event) => void saveGrants(event)}
              noValidate
              className="flex flex-col gap-4"
            >
              <FieldGroup className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-3">
                {grantNames.map((toolName) => (
                  <Field key={toolName} data-disabled={grantsBusy ? true : undefined}>
                    <FieldLabel htmlFor={'project-grant-' + toolName}>{toolName}</FieldLabel>
                    <Select
                      items={grantOptions}
                      value={grants[toolName] ?? (toolName === 'shell' ? 'ask' : 'allow')}
                      disabled={grantsBusy}
                      onValueChange={(value) => {
                        if (typeof value !== 'string') return;
                        setGrants((current) => ({ ...current, [toolName]: value }));
                      }}
                    >
                      <SelectTrigger
                        id={'project-grant-' + toolName}
                        aria-label={`工具授权：${toolName}`}
                        disabled={grantsBusy}
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent alignItemWithTrigger={false} side="bottom">
                        <SelectGroup>
                          {grantOptions.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                ))}
              </FieldGroup>
              <Field orientation="horizontal" data-disabled={grantsBusy ? true : undefined}>
                <Checkbox
                  id="project-settings-write"
                  checked={workspaceWrite}
                  disabled={grantsBusy}
                  onCheckedChange={(checked) => setWorkspaceWrite(checked)}
                />
                <FieldLabel htmlFor="project-settings-write" className="font-normal">
                  允许文件写入（关闭后文件写入、补丁与 Shell 请求按只读处理）
                </FieldLabel>
              </Field>
            </form>
          )}
        </CardContent>
        {workspace && (
          <CardFooter className="justify-end">
            <Button type="submit" form="project-grants-form" disabled={grantsBusy}>
              {grantsBusy && <Spinner data-icon="inline-start" aria-hidden="true" />}
              {grantsBusy ? '正在保存…' : '保存授权'}
            </Button>
          </CardFooter>
        )}
      </Card>
      <ConfirmDialog
        open={!!movePreview}
        onOpenChange={(next) => {
          if (next || moveBusy) return;
          setMovePreview(undefined);
          setMoveError('');
        }}
        title="确认迁移工程目录"
        description="请核对迁移范围。原目录会保留 .weave.bak 备份，迁移后需重新确认工具授权。"
        confirmLabel="确认迁移"
        confirmingLabel="正在迁移…"
        busy={moveBusy}
        confirmDisabled={!!movePreview && (!!movePreview.target || movePreview.activeRuns > 0)}
        error={moveError}
        onConfirm={() => void confirmMove()}
      >
        {movePreview && (
          <div role="group" aria-label="迁移工程预览" className="flex flex-col gap-2 text-sm">
            <p className="text-muted-foreground">
              从 <code className="font-mono text-xs wrap-anywhere">{movePreview.from}</code> 迁移到{' '}
              <code className="font-mono text-xs wrap-anywhere">{movePreview.to}</code>
            </p>
            <p className="text-muted-foreground">
              保留内容：{movePreview.kept.join('；')}
            </p>
            <p className="text-muted-foreground">
              需重新确认：{movePreview.requiresReauth.join('、')}
            </p>
            {movePreview.activeRuns > 0 && (
              <Alert variant="warning">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription>
                  仍有 {movePreview.activeRuns}{' '}
                  个运行中的任务，暂不能迁移；请等待任务结束或取消后再试。
                </AlertDescription>
              </Alert>
            )}
            {movePreview.target && (
              <Alert variant="destructive">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription>
                  目标目录已有工程“{movePreview.target.name}”（{movePreview.target.projectId}
                  ），请选择其他目录。
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}
      </ConfirmDialog>
      {moveChooser && (
        <DirectoryDialog
          title="迁移工程目录"
          description={
            (moveFallback ? '系统目录选择器不可用，已切换到页面内目录选择并保留原流程。' : '') +
            '选择新的工程目录。迁移会复制 .weave 数据、核对清单并保留源目录备份。'
          }
          confirmLabel="选择此目录"
          confirmingLabel="正在读取迁移预览…"
          explainError={(error) => describeProjectError(error, 'move')}
          onClose={() => {
            setMoveChooser(false);
            setMoveFallback(false);
            const preview = pendingPreview.current;
            pendingPreview.current = null;
            if (preview) openPreview(preview);
          }}
          onSelect={(path) => chooseMoveDirectory(path)}
        />
      )}
    </div>
  );
}
