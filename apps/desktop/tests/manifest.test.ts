import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DESKTOP_DIR = resolve(REPO_ROOT, 'apps', 'desktop');
const BUILD_DIR = join(DESKTOP_DIR, '.desktop-build');
const RESOURCES = join(BUILD_DIR, 'resources');
const MANIFEST = join(RESOURCES, 'manifest.json');

function walk(base: string, current = base, out: string[] = []): string[] {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) walk(base, full, out);
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'));
  }
  return out.sort();
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('构建清单：资源齐全、哈希一致且应用标识统一', (t) => {
  if (!existsSync(MANIFEST)) {
    t.skip('未找到桌面构建产物，可先运行 npm run desktop:build');
    return;
  }
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const stagePackage = JSON.parse(readFileSync(join(BUILD_DIR, 'package.json'), 'utf8'));
  assert.equal(manifest.format, 1);
  assert.equal(manifest.protocolVersion, 1);
  assert.equal(manifest.platform, process.platform);
  assert.equal(manifest.arch, process.platform === 'win32' ? 'x64' : 'amd64');
  assert.deepEqual(manifest.app, {
    name: '织序 Weave',
    packageName: 'weave-desktop',
    executable: process.platform === 'win32' ? 'weave-desktop.exe' : 'weave-desktop',
    desktopName: 'com.weave.app',
    appId: 'com.weave.app',
    version: stagePackage.version,
  });
  assert.equal(stagePackage.name, 'weave-desktop');
  assert.equal(stagePackage.productName, 'weave-desktop');
  assert.equal(stagePackage.desktopName, 'com.weave.app');
  assert.equal(stagePackage.main, 'main/main.cjs');
  assert.equal(stagePackage.dependencies, undefined);
  const electronVersion = JSON.parse(
    readFileSync(join(REPO_ROOT, 'node_modules', 'electron', 'package.json'), 'utf8'),
  ).version;
  assert.equal(manifest.electronVersion, electronVersion);

  const listed = new Map<string, { size: number; sha256: string }>();
  for (const entry of manifest.files) {
    assert.equal(listed.has(entry.path), false, '清单重复路径：' + entry.path);
    listed.set(entry.path, entry);
    const full = join(RESOURCES, ...entry.path.split('/'));
    assert.equal(existsSync(full), true, '缺少资源：' + entry.path);
    const stat = lstatSync(full);
    assert.equal(stat.isFile(), true, '资源不是普通文件：' + entry.path);
    assert.equal(stat.isSymbolicLink(), false, '资源包含符号链接：' + entry.path);
    assert.equal(stat.size, entry.size, '大小不一致：' + entry.path);
    assert.equal(sha256(full), entry.sha256, '哈希不一致：' + entry.path);
  }
  const actual = walk(RESOURCES).filter((file) => file !== 'manifest.json');
  assert.deepEqual(actual, [...listed.keys()].sort());

  for (const required of [
    'host/host.mjs',
    'host/worker.mjs',
    'host/001.sql',
    'web/index.html',
    'pages/loading.html',
    'pages/fault.html',
    'pages/index.html',
    'pages/fault.js',
    'pages/chrome.js',
    'pages/pages.css',
    'icons/512x512.png',
    'templates/projects/blank.json',
    'templates/agents/analyst.json',
    'licenses/THIRD-PARTY-NOTICES.md',
    'licenses/electron-LICENSE.txt',
    'licenses/chromium-LICENSES.html',
  ]) {
    assert.ok(listed.has(required), '缺少必需资源：' + required);
  }
  assert.equal(
    readFileSync(join(RESOURCES, 'host', '001.sql')).equals(
      readFileSync(join(REPO_ROOT, 'packages', 'dao', 'src', '001.sql')),
    ),
    true,
    '001.sql 与 DAO 源码不一致',
  );
});

test('构建清单：Web 入口引用完整，模板与源码一致', (t) => {
  if (!existsSync(MANIFEST)) {
    t.skip('未找到桌面构建产物，可先运行 npm run desktop:build');
    return;
  }
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
    files: { path: string }[];
  };
  const files = new Set(manifest.files.map((entry) => entry.path));
  const indexHtml = readFileSync(join(RESOURCES, 'web', 'index.html'), 'utf8');
  const references = [...indexHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(
    (match) => 'web' + match[1],
  );
  assert.ok(references.length > 0, 'Web 入口没有引用构建资源');
  for (const reference of references) {
    assert.ok(files.has(reference), 'Web 入口引用了缺失资源：' + reference);
  }
  assert.ok([...files].some((file) => /^web\/assets\/.*\.js$/.test(file)));
  assert.ok([...files].some((file) => /^web\/assets\/.*\.css$/.test(file)));

  const sourceTemplates = walk(join(REPO_ROOT, 'templates'));
  const stagedTemplates = [...files]
    .filter((file) => file.startsWith('templates/'))
    .map((file) => file.slice('templates/'.length))
    .sort();
  assert.deepEqual(stagedTemplates, sourceTemplates);
});

test('构建清单：排除敏感文件与构建机路径，Host 不依赖开发工具', (t) => {
  if (!existsSync(MANIFEST)) {
    t.skip('未找到桌面构建产物，可先运行 npm run desktop:build');
    return;
  }
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const forbidden =
    /(^|\/)(\.env(\.|$)|\.git($|\/)|node_modules($|\/)|tests?($|\/)|data($|\/)|logs($|\/)|\.desktop-build($|\/)|\.desktop-dev($|\/))|\.map$/i;
  const ptyAllowed =
    /^host\/node_modules\/node-pty\/(?:package\.json|LICENSE|lib\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.js|build\/Release\/[A-Za-z0-9._-]+)$/;
  for (const entry of manifest.files) {
    if (/^host\/node_modules\/node-pty\//.test(entry.path)) {
      assert.equal(ptyAllowed.test(entry.path), true, '包含未允许的 node-pty 文件：' + entry.path);
      continue;
    }
    assert.equal(forbidden.test(entry.path), false, '包含禁止打包的路径：' + entry.path);
    assert.equal(
      entry.path.split('/').some((segment: string) => segment.startsWith('.')),
      false,
      '包含隐藏文件：' + entry.path,
    );
  }
  const host = readFileSync(join(RESOURCES, 'host', 'host.mjs'), 'utf8');
  const worker = readFileSync(join(RESOURCES, 'host', 'worker.mjs'), 'utf8');
  assert.equal(host.includes('tsx/esm/api'), false);
  assert.equal(worker.includes('tsx/esm/api'), false);
  assert.equal(host.includes('packages/tool-file/src/worker.mjs'), false);
  assert.equal(/from\s+['"]vite['"]|require\(['"]vite['"]\)/.test(host), false);
  assert.match(host, /CreateRequire\(import\.meta\.url\)/);
  assert.match(host, /worker\.mjs/);

  const needles = [REPO_ROOT, homedir()];
  const scan = (rel: string) => {
    if (rel.startsWith('licenses/')) return;
    if (!/\.(?:m?js|cjs|json|html|css|sql|txt)$/.test(rel)) return;
    const text = readFileSync(join(RESOURCES, ...rel.split('/')), 'utf8');
    for (const needle of needles) {
      assert.equal(text.includes(needle), false, `资源包含构建机路径 ${needle}：${rel}`);
    }
  };
  for (const entry of manifest.files) scan(entry.path);
});

test('构建清单：主进程与预加载只暴露受限桥接', (t) => {
  if (!existsSync(MANIFEST)) {
    t.skip('未找到桌面构建产物，可先运行 npm run desktop:build');
    return;
  }
  const preload = readFileSync(join(BUILD_DIR, 'preload', 'preload.cjs'), 'utf8');
  assert.equal((preload.match(/exposeInMainWorld\(/g) ?? []).length, 1);
  assert.match(preload, /exposeInMainWorld\(BRIDGE_GLOBAL, api\)/);
  assert.equal(/exposeInMainWorld\([^)]*ipcRenderer/.test(preload), false);
  for (const channel of [
    'weave:window-state',
    'weave:set-theme',
    'weave:window-action',
    'weave:show-welcome',
    'weave:activate-project',
    'weave:choose-directory',
    'weave:reveal-item',
    'weave:request-quit',
    'weave:fault-action',
    'weave:window-state-changed',
    'weave:command',
    'weave:respond',
    'weave:close-project-window',
    'weave:new-project',
    'weave:open-project-dialog',
    'weave:cancel-open-project',
    'weave:app-info',
    'weave:copy-diagnostic-id',
    'weave:open-external',
    'weave:edit-action',
    'weave:reset-zoom',
  ]) {
    assert.ok(preload.includes(channel), '预加载缺少通道：' + channel);
  }
  assert.equal(/require\(["'](?:node:)?(?:fs|path|child_process|net|http)["']\)/.test(preload), false);
  const main = readFileSync(join(BUILD_DIR, 'main', 'main.cjs'), 'utf8');
  assert.match(main, /require\("electron"\)/);
  assert.match(main, /require\("node:child_process"\)/);
});

test('electron-builder 配置与应用标识、锁定版本一致', () => {
  const yml = readFileSync(join(DESKTOP_DIR, 'electron-builder.yml'), 'utf8');
  const electronVersion = JSON.parse(
    readFileSync(join(REPO_ROOT, 'node_modules', 'electron', 'package.json'), 'utf8'),
  ).version;
  assert.match(yml, /^appId: com\.weave\.app$/m);
  assert.match(yml, /^productName: weave-desktop$/m);
  assert.match(yml, new RegExp('^electronVersion: ' + electronVersion.replaceAll('.', '\\.') + '$', 'm'));
  assert.match(yml, /^  output: \.\.\/\.\.\/\.\.\/release\/desktop$/m);
  assert.match(yml, /^  executableName: weave-desktop$/m);
  assert.match(yml, /^  syncDesktopName: true$/m);
  assert.match(yml, /^      Name: 织序 Weave$/m);
  assert.match(yml, /^  packageName: weave-desktop$/m);
  assert.match(yml, /^  artifactName: weave-desktop_\$\{version\}_amd64\.\$\{ext\}$/m);
  assert.match(yml, /^    - target: deb$/m);
  assert.match(yml, /^        - x64$/m);
  assert.equal(/^  target:/m.test(yml), true);
  assert.equal(yml.includes('afterInstall'), false, '安装包不应添加 root 用户目录初始化脚本');
  assert.equal(yml.includes('asarUnpack'), false);
  assert.match(yml, /^  - "!node_modules\/\*\*"$/m);
});

test('原生打包仅接受同平台 x64 目标', async () => {
  const { desktopTarget } = await import(new URL('../scripts/build.mjs', import.meta.url).href);
  const win = desktopTarget('win32', 'x64', 'win');
  assert.equal(win.selector, '--win');
  assert.equal(win.unpacked, 'win-unpacked');
  assert.equal(win.suffix, '_x64.exe');
  assert.equal(desktopTarget('linux', 'x64', 'deb').suffix, '_amd64.deb');
  assert.throws(() => desktopTarget('linux', 'x64', 'win'), /不支持/);
  assert.throws(() => desktopTarget('win32', 'x64', 'deb'), /不支持/);
  assert.throws(() => desktopTarget('win32', 'arm64', 'pack'), /不支持/);
  assert.throws(() => desktopTarget('darwin', 'x64', 'pack'), /不支持/);
});

test('NSIS 使用未签名的当前用户安装向导和桌面、开始菜单快捷方式', () => {
  const config = readFileSync(join(DESKTOP_DIR, 'electron-builder.yml'), 'utf8');
  assert.match(config, /^win:\s+target:\s+- target: nsis\s+arch:\s+- x64$/m);
  assert.match(config, /^  signExecutable: false$/m);
  assert.match(config, /^nsis:\s+artifactName: weave-desktop_\$\{version\}_x64\.exe$/m);
  for (const key of ['oneClick', 'perMachine', 'allowElevation']) assert.ok(config.includes(key + ': false'));
  for (const key of ['createDesktopShortcut', 'createStartMenuShortcut']) assert.ok(config.includes(key + ': true'));
});

test('Windows NSIS 安装器与解包资源完整，摘要和版本一致', (t) => {
  const output = join(REPO_ROOT, 'release', 'desktop');
  const version = JSON.parse(readFileSync(join(DESKTOP_DIR, 'package.json'), 'utf8')).version;
  const filename = `weave-desktop_${version}_x64.exe`;
  const installer = join(output, filename);
  if (!existsSync(installer)) return t.skip('请先在 Windows x64 上运行 npm run desktop:win');
  const bytes = readFileSync(installer);
  assert.equal(bytes.toString('ascii', 0, 2), 'MZ');
  assert.equal(bytes.toString('ascii', bytes.readUInt32LE(60), bytes.readUInt32LE(60) + 4), 'PE\0\0');
  assert.equal(readFileSync(installer + '.sha256', 'utf8').trim(), sha256(installer) + '  ' + filename);
  const unpacked = join(output, 'win-unpacked');
  assert.ok(existsSync(join(unpacked, 'weave-desktop.exe')));
  const resources = join(unpacked, 'resources');
  assert.ok(existsSync(join(resources, 'app.asar')));
  const manifest = JSON.parse(readFileSync(join(resources, 'manifest.json'), 'utf8'));
  assert.equal(manifest.platform, 'win32');
  assert.equal(manifest.arch, 'x64');
  assert.equal(manifest.app.version, version);
  for (const entry of manifest.files) assert.equal(sha256(join(resources, entry.path)), entry.sha256);
});
