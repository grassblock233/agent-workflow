import type { RunSnapshot } from './types';

export const QUIET_MS = 60_000;

export function monitorProgress(run?: Pick<RunSnapshot, 'live' | 'status' | 'pending'>) {
  return run?.live === true && run.status === 'running' && !run.pending;
}

/** Match public error codes only. Keep the original reason available for inspection. */
export function failureAdvice(reason?: string) {
  const code = reason?.trim().split(/[\s:：]/, 1)[0];
  switch (code) {
    case 'MISSING_CREDENTIAL':
    case 'AUTH_FAILED':
    case 'HTTP_401':
    case 'HTTP_403':
      return '模型凭据缺失或访问被拒。请在模型库核对供应商密钥、模型权限并测试连接。';
    case 'MODEL_NOT_FOUND':
    case 'MODEL_UNAVAILABLE':
    case 'HTTP_404':
      return '模型或接口不可用。请核对模型 ID、服务地址和角色绑定。';
    case 'HTTP_429':
    case 'RATE_LIMITED':
      return '请求受到限流。请检查供应商额度和并发限制，稍后再试。';
    case 'CONTEXT_CAPACITY':
    case 'CONTEXT_LENGTH_EXCEEDED':
      return '模型上下文容量不足。请缩短输入、减少工具返回内容或选择更大上下文的模型。';
    case 'TOOLS_NOT_SUPPORTED':
    case 'MODEL_TOOLS_UNSUPPORTED':
      return '模型不支持工具调用。请更换支持工具的模型或移除不必要的工具绑定。';
    case 'MCP_TIMEOUT':
    case 'MCP_CONNECT_FAILED':
      return 'MCP 服务未及时响应。请在能力库核对启动参数和服务状态，测试连接。';
    case 'TIMEOUT':
    case 'ETIMEDOUT':
    case 'DISCONNECTED':
    case 'ADDRESS_UNREACHABLE':
      return '请求超时或连接中断。请检查网络与目标服务，先核对上一次请求是否已生效。';
    case 'MISSING_REQUIRED_OUTPUT':
      return '缺少必填输出。请对照节点输出端口检查实际返回的字段名与内容。';
    case 'INVALID_ACTIVE_EXITS':
    case 'NO_PROGRESS':
      return '工作流无法继续推进。请检查分支条件、上游输入和出口连线。';
    case 'CHILD_FAILED':
    case 'MEMBER_FAILED':
      return '子任务失败。请展开子图，查看失败成员或节点的第一条错误。';
    case 'COMMAND_FAILED':
      return '命令执行失败。请核对工作目录、依赖和工具返回的错误输出。';
    default:
      return '请查看失败或阻塞节点的「运行」记录，核对输入与最后一次工具调用。重跑前确认外部操作是否已生效。';
  }
}
