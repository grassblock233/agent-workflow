import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DESKTOP_DIR = resolve(REPO_ROOT, 'apps', 'desktop');
const RELEASE_DIR = join(REPO_ROOT, 'release', 'desktop');
const VERSION = JSON.parse(readFileSync(join(DESKTOP_DIR, 'package.json'), 'utf8')).version;

function hasDpkg(): boolean {
  return spawnSync('dpkg-deb', ['--version'], { stdio: 'ignore' }).status === 0;
}

function filesIn(base: string, current = base, out: string[] = []): string[] {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) filesIn(base, full, out);
    else out.push(relative(base, full).split(sep).join('/'));
  }
  return out.sort();
}

function extract(t: TestContext, deb: string) {
  const root = mkdtempSync(join(tmpdir(), 'weave desktop deb '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  const control = join(root, 'control');
  const unpack = spawnSync('dpkg-deb', ['-x', deb, data], { encoding: 'utf8' });
  assert.equal(unpack.status, 0, unpack.stderr);
  const unpackControl = spawnSync('dpkg-deb', ['-e', deb, control], { encoding: 'utf8' });
  assert.equal(unpackControl.status, 0, unpackControl.stderr);
  return { root, data, control };
}

test('DEB 元数据、控制脚本与文件清单符合发布约束', (t) => {
  if (!hasDpkg()) {
    t.skip('缺少 dpkg-deb，无法检查 DEB 元数据');
    return;
  }
  if (!existsSync(RELEASE_DIR)) {
    t.skip('未找到 release/desktop，可先运行 npm run desktop:deb');
    return;
  }
  const debs = readdirSync(RELEASE_DIR).filter((name) => /^weave-desktop_.*_amd64\.deb$/.test(name));
  if (debs.length === 0) {
    t.skip('未找到 amd64 DEB，可先运行 npm run desktop:deb');
    return;
  }
  assert.equal(debs.length, 1, '应只有一个 amd64 DEB');
  const deb = join(RELEASE_DIR, debs[0]);
  assert.equal(debs[0], `weave-desktop_${VERSION}_amd64.deb`);

  const info = spawnSync('dpkg-deb', ['-I', deb], { encoding: 'utf8' });
  assert.equal(info.status, 0, info.stderr);
  const metadata = info.stdout;
  assert.match(metadata, /^ Package: weave-desktop$/m);
  assert.match(metadata, new RegExp('^ Version: ' + VERSION.replaceAll('.', '\\.') + '$', 'm'));
  assert.match(metadata, /^ Architecture: amd64$/m);
  assert.match(metadata, /^ Maintainer: .+<[^>]+>$/m);
  assert.match(metadata, /^ Homepage: https:\/\/github\.com\/grassblock233\/agent-workflow$/m);
  assert.match(metadata, /^ Depends: .*libgtk-3-0/m);
  assert.match(metadata, /^ Description: 织序 Weave/m);

  const shaFile = deb + '.sha256';
  assert.equal(existsSync(shaFile), true, '缺少 SHA-256 校验文件，请运行 npm run desktop:deb');
  const sidecar = readFileSync(shaFile, 'utf8').trim().split(/\s+/);
  const actualHash = createHash('sha256').update(readFileSync(deb)).digest('hex');
  assert.equal(sidecar[0], actualHash);
  assert.equal(sidecar[1], debs[0]);

  const extracted = extract(t, deb);
  const appRoot = join(extracted.data, 'opt', 'weave-desktop');
  const resources = join(appRoot, 'resources');
  assert.equal(existsSync(join(appRoot, 'weave-desktop')), true);
  assert.equal(statSync(join(appRoot, 'weave-desktop')).mode & 0o111 ? true : false, true);
  assert.equal(existsSync(join(resources, 'app.asar')), true);
  assert.equal(existsSync(join(resources, 'manifest.json')), true);
  const manifest = JSON.parse(readFileSync(join(resources, 'manifest.json'), 'utf8'));
  assert.equal(manifest.app.name, '织序 Weave');
  assert.equal(manifest.app.packageName, 'weave-desktop');
  assert.equal(manifest.app.desktopName, 'com.weave.app');
  assert.equal(manifest.app.appId, 'com.weave.app');
  assert.equal(manifest.app.version, VERSION);
  for (const entry of manifest.files) {
    assert.equal(
      existsSync(join(resources, ...entry.path.split('/'))),
      true,
      'DEB 缺少资源：' + entry.path,
    );
  }
  const stagedHost = join(DESKTOP_DIR, '.desktop-build', 'resources', 'host', 'host.mjs');
  if (existsSync(stagedHost)) {
    assert.ok(
      readFileSync(join(resources, 'host', 'host.mjs')).equals(readFileSync(stagedHost)),
      'DEB 中的 Host 与暂存产物不一致',
    );
  }

  const files = filesIn(resources);
  const forbidden =
    /(^|\/)(\.env(\.|$)|\.git($|\/)|node_modules($|\/)|tests?($|\/)|data($|\/)|logs($|\/))|\.map$/i;
  for (const file of files) {
    if (/^host\/node_modules\/node-pty\//.test(file)) continue;
    assert.equal(forbidden.test(file), false, 'DEB 资源包含禁止路径：' + file);
    assert.equal(
      file.split('/').some((segment) => segment.startsWith('.')),
      false,
      'DEB 资源包含隐藏文件：' + file,
    );
  }
  for (const file of files) {
    const mode = statSync(join(resources, ...file.split('/'))).mode & 0o777;
    assert.equal(mode & 0o022, 0, 'DEB 资源不应组或其他用户可写：' + file);
  }
  const hostText = readFileSync(join(resources, 'host', 'host.mjs'), 'utf8');
  assert.equal(hostText.includes(REPO_ROOT), false);
  assert.equal(hostText.includes('tsx/esm/api'), false);

  const desktopFile = join(extracted.data, 'usr', 'share', 'applications', 'com.weave.app.desktop');
  assert.equal(existsSync(desktopFile), true);
  const desktop = readFileSync(desktopFile, 'utf8');
  assert.match(desktop, /^Name=织序 Weave$/m);
  assert.match(desktop, /^Exec=\/opt\/weave-desktop\/weave-desktop %U$/m);
  assert.match(desktop, /^Terminal=false$/m);
  assert.match(desktop, /^Type=Application$/m);
  assert.match(desktop, /^Icon=weave-desktop$/m);
  assert.match(desktop, /^StartupWMClass=com\.weave\.app$/m);
  assert.match(desktop, /^Categories=Development;$/m);

  const icon = join(
    extracted.data,
    'usr',
    'share',
    'icons',
    'hicolor',
    '512x512',
    'apps',
    'weave-desktop.png',
  );
  assert.equal(existsSync(icon), true);
  assert.equal(statSync(icon).isFile(), true);

  const postinst = readFileSync(join(extracted.control, 'postinst'), 'utf8');
  const postrm = readFileSync(join(extracted.control, 'postrm'), 'utf8');
  for (const script of [postinst, postrm]) {
    assert.equal(script.includes('$HOME'), false);
    assert.equal(script.includes('/home/'), false);
    assert.equal(script.includes('.config/weave'), false);
    assert.equal(script.includes('workflows.sqlite'), false);
    assert.equal(script.includes('mkdir'), false);
  }
  assert.match(postinst, /update-desktop-database/);
  assert.match(postinst, /update-alternatives|ln -sf/);
  assert.match(postrm, /update-alternatives|rm -f/);
});
