import { mkdirSync } from 'node:fs';
import { join, parse } from 'node:path';
import type { ShellSpec, TerminalManagerOptions } from '@weave/terminal';

/** 真实终端测试只在调用者负责回收的临时目录内写入用户状态。 */
export function terminalFixture(root: string): Pick<TerminalManagerOptions, 'shell' | 'env'> {
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  const config = join(root, 'config');
  const data = join(root, 'data');
  const cache = join(root, 'cache');
  const runtime = join(root, 'runtime');
  const state = join(root, 'state');
  for (const dir of [home, temp, config, data, cache, runtime, state]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const common = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    TEMP: temp,
    TMP: temp,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  };
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const file = join(systemRoot, 'System32', 'cmd.exe');
    const drive = parse(home).root.slice(0, -1);
    return {
      shell: () => ({ file, args: ['/d'], name: 'cmd' }),
      env: () => ({
        ...common,
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        ComSpec: file,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        USERPROFILE: home,
        HOMEDRIVE: drive,
        HOMEPATH: home.slice(drive.length),
        APPDATA: config,
        LOCALAPPDATA: data,
        PROGRAMDATA: data,
      }),
    };
  }

  const shell: ShellSpec = { file: '/bin/bash', args: ['--noprofile', '--norc'], name: 'bash' };
  return {
    shell: () => shell,
    env: () => ({
      ...common,
      SHELL: shell.file,
      TMPDIR: temp,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      XDG_CACHE_HOME: cache,
      XDG_RUNTIME_DIR: runtime,
      XDG_STATE_HOME: state,
      ZDOTDIR: home,
      HISTFILE: join(home, '.bash_history'),
    }),
  };
}
