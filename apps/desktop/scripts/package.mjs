import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_DIR,
  APP_IDENTITY,
  BUILD_DIR,
  REPO_ROOT,
  buildDesktop,
  ensureElectronBinary,
  verifyStage,
} from './build.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] === 'pack' ? 'pack' : 'deb';
const OUTPUT_DIR = join(REPO_ROOT, 'release', 'desktop');

function builderCommand() {
  return join(
    REPO_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder',
  );
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw Error(`${command} ${args.join(' ')} 退出码 ${result.status ?? 'unknown'}`);
  }
}

function assertTarget() {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw Error(`桌面打包只支持 linux x64（当前 ${process.platform} ${process.arch}）`);
  }
}

async function main() {
  // 产物按 0644/0755 生成，避免组或其他用户可写。
  process.umask(0o022);
  assertTarget();
  ensureElectronBinary();
  await buildDesktop({ check: true, web: true });
  verifyStage(BUILD_DIR);

  if (mode === 'pack') {
    const unpacked = join(OUTPUT_DIR, 'linux-unpacked');
    rmSync(unpacked, { recursive: true, force: true });
  } else {
    const existing = existsSync(OUTPUT_DIR) ? readdirSync(OUTPUT_DIR) : [];
    for (const entry of existing) {
      // 目录不存在时由 electron-builder 创建；存在时只清理本应用旧的 deb 与校验值。
      if (/^weave-desktop_.*_amd64\.deb(\.sha256)?$/.test(entry)) {
        rmSync(join(OUTPUT_DIR, entry), { force: true });
      }
    }
  }

  const args = [
    '--config',
    join(APP_DIR, 'electron-builder.yml'),
    '--linux',
    '--x64',
    ...(mode === 'pack' ? ['--dir'] : []),
  ];
  run(builderCommand(), args, { cwd: BUILD_DIR });

  if (mode === 'pack') {
    const unpacked = join(OUTPUT_DIR, 'linux-unpacked');
    const executable = join(unpacked, APP_IDENTITY.executableName);
    const required = [
      executable,
      join(unpacked, 'resources', 'manifest.json'),
      join(unpacked, 'resources', 'host', 'host.mjs'),
      join(unpacked, 'resources', 'web', 'index.html'),
    ];
    for (const file of required) {
      if (!existsSync(file)) throw Error('解包应用缺少文件：' + relative(REPO_ROOT, file));
    }
    console.log(`解包应用已生成：${relative(REPO_ROOT, unpacked)}`);
    return;
  }

  const debs = existsSync(OUTPUT_DIR)
    ? readdirSync(OUTPUT_DIR).filter((name) => /^weave-desktop_.*_amd64\.deb$/.test(name))
    : [];
  if (debs.length !== 1) throw Error(`应只生成一个 amd64 DEB，实际 ${debs.length} 个`);
  const deb = join(OUTPUT_DIR, debs[0]);
  const hash = createHash('sha256').update(readFileSync(deb)).digest('hex');
  const shaFile = deb + '.sha256';
  writeFileSync(shaFile, `${hash}  ${debs[0]}\n`);

  const dpkg = '/usr/bin/dpkg-deb';
  if (existsSync(dpkg)) {
    const info = spawnSync(dpkg, ['-I', deb], { encoding: 'utf8' });
    if (info.status !== 0) throw Error('dpkg-deb -I 失败：' + (info.stderr || 'unknown'));
    if (!/^\s*Package: weave-desktop$/m.test(info.stdout)) throw Error('DEB Package 字段不正确');
    if (!/^\s*Architecture: amd64$/m.test(info.stdout)) throw Error('DEB Architecture 字段不正确');
    const contents = spawnSync(dpkg, ['-c', deb], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (contents.status !== 0) throw Error('dpkg-deb -c 失败：' + (contents.stderr || 'unknown'));
    if (!contents.stdout.includes('/resources/manifest.json')) {
      throw Error('DEB 未包含桌面资源清单');
    }
  }
  console.log(`DEB 已生成：${relative(REPO_ROOT, deb)}`);
  console.log(`SHA-256：${hash}`);
  console.log(`校验文件：${relative(REPO_ROOT, shaFile)}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
