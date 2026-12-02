import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Fault } from './runs/types.ts';

export async function pickWorkspace(): Promise<string | undefined> {
  if (process.platform !== 'win32') throw new Fault(501, '文件夹选择需要 Windows 桌面环境');
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const source = await readFile(new URL('./workspace-dialog.cs', import.meta.url), 'utf8');
    const command = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(source).toString('base64')}'))
Add-Type -TypeDefinition $source
$path = [Weave.Windows.WorkspaceDialog]::Pick('选择 Weave 工作区')
if ($null -ne $path) { [Console]::Write($path) }
`;
    // The browser cannot supply a local absolute path. Only this fixed desktop dialog can choose one.
    const {stdout} = await promisify(execFile)(powershell, [
      '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')
    ], {windowsHide: true, timeout: 180_000});
    return stdout || undefined;
  } catch {
    throw new Fault(503, '无法完成文件夹选择，请确认服务在 Windows 桌面会话中运行后重试');
  }
}
