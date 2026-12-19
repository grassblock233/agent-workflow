/** 终端宿主使用的稳定错误码。HTTP 层按 `status` 返回，不把终端内容写进错误消息。 */
export type TerminalError = Error & { code: string; status: number };

export function terminalError(code: string, status: number, detail?: string): TerminalError {
  const error = new Error(detail ? code + ' ' + detail : code) as TerminalError;
  error.code = code;
  error.status = status;
  return error;
}
