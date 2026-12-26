import { notifyError } from '../lib/notify';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkspaceGit } from '@weave/contracts';
import { request, type RequestError } from '../api/index';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';

function explain(error: RequestError) {
  switch (error.code) {
    case 'WORKSPACE_NOT_REPOSITORY_ROOT':
      return '请从 Git 仓库根目录打开工程。' + error.message.replace(error.code, '');
    case 'GIT_UNAVAILABLE':
      return '未找到 Git，请安装 Git 并检查服务进程的 PATH。';
    case 'REPOSITORY_UNAVAILABLE':
      return '无法读取仓库，请检查 Git 目录和访问权限。';
    case 'GIT_STATE_CHANGED':
      return '仓库状态已变化，请重新核对暂存文件和操作。';
    default:
      return error.message || 'Git 检查失败，请检查工程权限后重试。';
  }
}

type Result = { path: string; git?: WorkspaceGit; error?: string };
export function useProjectGit(id: string, version?: number) {
  const path = 'workspaces/' + encodeURIComponent(id) + '/git';
  const [result, setResult] = useState<Result>();
  const [checking, setChecking] = useState(false);
  const [writing, setWriting] = useState(false);
  const report = notifyError;
  const read = useRef<AbortController | undefined>(undefined);
  const owner = useRef('');
  const write = useRef(false);
  const refresh = useCallback(async () => {
    if (owner.current !== path || !version) return false;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    setChecking(true);
    try {
      const git = await request<WorkspaceGit>(path, undefined, 'GET', controller.signal);
      if (controller.signal.aborted) return false;
      setResult({ path, git });
      return git.status === 'ready';
    } catch (error) {
      if (!controller.signal.aborted) setResult({ path, error: explain(error as RequestError) });
      return false;
    } finally {
      if (!controller.signal.aborted) setChecking(false);
    }
  }, [path, version]);
  useEffect(() => {
    owner.current = path;
    setResult(undefined);
    const check = () => {
      if (!write.current) void refresh();
    };
    check();
    window.addEventListener('focus', check);
    return () => {
      owner.current = '';
      read.current?.abort();
      window.removeEventListener('focus', check);
    };
  }, [path, refresh]);
  const current = result?.path === path ? result : undefined;
  const git = current?.git;
  const reason =
    current?.error ??
    (git?.status === 'missing'
      ? '当前工程尚未初始化 Git 仓库'
      : git?.status === 'unborn'
        ? '仓库尚无首次提交'
        : git
          ? ''
          : '正在检查 Git 仓库…');
  async function apply() {
    if (!git?.action || checking || write.current || owner.current !== path) return;
    const { kind, confirmation } = git.action;
    write.current = true;
    setWriting(true);
    try {
      await request<WorkspaceGit>(path, { kind, confirmation, expectedVersion: git.version });
    } catch (error) {
      if (owner.current === path) report(explain(error as RequestError));
    } finally {
      write.current = false;
      setWriting(false);
      await refresh();
    }
  }
  return { git, reason, busy: checking || writing, refresh, apply };
}
export type ProjectGitState = ReturnType<typeof useProjectGit>;

export function ProjectGitTask({ state }: { state: ProjectGitState }) {
  const { git, reason, busy, refresh, apply } = state;
  const [confirmation, setConfirmation] = useState<string>();
  const action = git?.action;
  const init = action?.kind === 'init';
  const label = init ? '初始化 Git 仓库' : git?.staged.length ? '创建首次提交' : '创建首次空提交';
  const confirmed = action && action.confirmation === confirmation;
  return (
    <section
      className="studio-bottom-note flex flex-col gap-2 border-b border-border px-3.5 py-2.5 text-xs text-muted-foreground"
      aria-label="工程 Git 待处理"
    >
      <strong className="text-sm font-medium text-foreground">{reason}</strong>
      {git && <p className="m-0 font-mono text-[11.5px] wrap-anywhere">{git.root}</p>}
      {git?.status === 'unborn' && (
        <>
          {git.staged.length ? (
            <Collapsible defaultOpen className="min-w-0">
              <CollapsibleTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-auto justify-start px-0 py-0 text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
                  />
                }
              >
                已暂存 {git.staged.length} 个文件
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-1.5">
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {git.staged.map((path) => (
                  <li key={path}>
                    <code className="font-mono text-[11.5px] wrap-anywhere">{path}</code>
                  </li>
                ))}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          ) : (
            <p>暂存区为空，首次提交将不包含文件。</p>
          )}
          <p>只提交已暂存的内容。未跟踪文件和未暂存的改动不会进入执行工作树。</p>
          {git.changes.some((line) => line.slice(3).startsWith('.weave/')) && (
            <p>工程元数据也在变更中。可自行配置本地 Git 忽略规则，已跟踪文件仍会显示。</p>
          )}
        </>
      )}
      {git && !action && <p>当前无可用操作，请检查写入权限和未结束的 Git 操作。</p>}
      {action &&
        (confirmed ? (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setConfirmation(undefined);
                void apply();
              }}
            >
              确认{label}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setConfirmation(undefined)}>
              取消
            </Button>
          </div>
        ) : (
          <Button
            size="sm"
            variant="outline"
            className="self-start"
            disabled={busy}
            onClick={() => setConfirmation(action.confirmation)}
          >
            {label}
          </Button>
        ))}
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        disabled={busy}
        onClick={() => {
          setConfirmation(undefined);
          void refresh();
        }}
      >
        重新检查
      </Button>
    </section>
  );
}
