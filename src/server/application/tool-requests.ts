import { dependencyURL, download } from '../infrastructure/dependency.ts';
import { files, nativeShell } from '../infrastructure/worktree.ts';
import { insist, obj, str } from '../runs/types.ts';
import type { ToolScope, WorkflowContext } from '../runs/context.ts';
import type { Json } from '../workflow/graph.ts';
import type { ToolCall } from '../workflow/model.ts';
import type { ShellOutput } from '../runs/log-types.ts';

type ToolContext = Pick<WorkflowContext, 'ask' | 'keep' | 'effect'> & {
  readonly signal: AbortSignal;
  evidence(key: string, id: string, result: Json): void;
};

export type ToolObserver = {
  execute<T>(fn: () => T | Promise<T>): Promise<T>;
  shellOutput(output: ShellOutput): void;
};

export async function executeToolRequest(
  ctx: ToolContext, key: string, agentId: string, request: {id: string; call: ToolCall}, scope?: ToolScope,
  observer?: ToolObserver
): Promise<Json> {
  insist(scope, '无工具授权');
  const {id, call} = request;
  const step = key + '/' + id;
  const x = obj(JSON.parse(call.function.arguments));
  const name = call.function.name;
  const effect = <T>(suffix: string, fn: () => T | Promise<T>) =>
    ctx.effect(step + suffix, () => observer ? observer.execute(fn) : fn());

  if (name === 'shell') {
    const command = str(x.command), reason = str(x.reason);
    const answer = ctx.ask(step, {
      kind: 'tool_approval', agentId, taskId: agentId, callId: call.id, command,
      cwd: scope.cwd, reason, requestedScope: 'native_shell',
      question: '原生 Shell 使用当前用户权限，可访问工作树外的文件和网络。是否仅批准这次命令？'
    });
    if (!obj(answer).allow) {
      const result = {ok: false, error: '用户拒绝执行'};
      ctx.keep(key + '/test-requested', true);
      return result;
    }
    ctx.keep(key + '/test-requested', true);
    const evidence = await effect('/shell', () => nativeShell(command, scope.cwd, ctx.signal, observer?.shellOutput));
    const result = {ok: evidence.code === 0, ...evidence};
    ctx.evidence(key, id, {...result, command, reason});
    return result;
  }

  if (name === 'fetch_dependency') {
    insist(scope.write, '没有写权限', 403);
    const url = dependencyURL(x.url), path = str(x.path), reason = str(x.reason);
    const answer = ctx.ask(step, {
      kind: 'tool_approval', agentId, taskId: agentId, callId: call.id, url, path,
      cwd: scope.cwd, reason, requestedScope: 'dependency_download', question: '允许从指定依赖源下载此文件？'
    });
    return obj(answer).allow
      ? {ok: true, ...(await effect('/download', () => download(scope.cwd, path, url, ctx.signal)))}
      : {ok: false, error: '用户拒绝下载'};
  }

  insist(name !== 'write_file' || scope.write && (!scope.conflicts || scope.conflicts.includes(str(x.path))), '没有写权限', 403);
  const result = {ok: true, value: await effect('/file', () => files(scope.cwd, name, x))};
  if (name === 'read_file' || name === 'list_files') ctx.keep(key + '/inspected', true);
  return result;
}
