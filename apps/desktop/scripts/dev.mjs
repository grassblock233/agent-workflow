import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import electronPath from 'electron';
import { BUILD_DIR, REPO_ROOT, buildDesktop } from './build.mjs';

const args = process.argv.slice(2);
const buildArgs = args.filter((arg) => arg.startsWith('--skip-'));
const passThrough = args.filter((arg) => !arg.startsWith('--skip-'));

try {
  await buildDesktop({
    check: !buildArgs.includes('--skip-check'),
    web: !buildArgs.includes('--skip-web'),
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

// 开发实例使用仓库内隔离的 XDG 根与独立桌面标识，不读取正式用户数据。
const devRoot = join(REPO_ROOT, '.desktop-dev');
mkdirSync(devRoot, { recursive: true });
const env = {
  ...process.env,
  WEAVE_DESKTOP_DEV: '1',
  XDG_CONFIG_HOME: join(devRoot, 'config'),
  XDG_DATA_HOME: join(devRoot, 'data'),
  XDG_STATE_HOME: join(devRoot, 'state'),
  XDG_CACHE_HOME: join(devRoot, 'cache'),
};
const electronArgs = [];
if (process.env.WEAVE_DESKTOP_NO_SANDBOX === '1') electronArgs.push('--no-sandbox');
electronArgs.push(BUILD_DIR, ...passThrough);

const child = spawn(electronPath, electronArgs, { stdio: 'inherit', env });
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
child.on('error', (error) => {
  console.error(error);
  process.exitCode = 1;
});
