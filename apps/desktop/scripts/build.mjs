import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const APP_DIR = resolve(SCRIPT_DIR, '..');
export const REPO_ROOT = resolve(APP_DIR, '..', '..');
export const BUILD_DIR = join(APP_DIR, '.desktop-build');
export const RESOURCES_DIR = join(BUILD_DIR, 'resources');

export const APP_IDENTITY = {
  productName: '织序 Weave',
  packageName: 'weave-desktop',
  executableName: process.platform === 'win32' ? 'weave-desktop.exe' : 'weave-desktop',
  desktopName: 'com.weave.app',
  appId: 'com.weave.app',
};

const APP_VERSION = JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8')).version;
const ALLOWED_RESOURCE_PATTERNS = [
  /^host\/(host\.mjs|001\.sql|worker\.mjs)$/,
  /^host\/node_modules\/node-pty\/(?:package\.json|LICENSE|lib\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.js|build\/Release\/[A-Za-z0-9._-]+)$/,
  /^web\/[A-Za-z0-9._@/-]+$/,
  /^templates\/(agents|projects|workflows)\/[A-Za-z0-9._@/-]+\.json$/,
  /^pages\/(loading\.html|fault\.html|index\.html|fault\.js|chrome\.js|pages\.css)$/,
  /^icons\/\d+x\d+\.png$/,
  /^licenses\/[A-Za-z0-9._-]+$/,
];
const FORBIDDEN_PATH =
  /(^|\/)(\.env(\.|$)|\.git($|\/)|\.desktop-build($|\/)|\.desktop-dev($|\/)|node_modules($|\/)|tests?($|\/)|data($|\/)|logs($|\/))|\.map$/i;
const NODE_PTY_PATH =
  /^host\/node_modules\/node-pty\/(?:package\.json|LICENSE|lib\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.js|build\/Release\/[A-Za-z0-9._-]+)$/;
const forbiddenResource = (path) => FORBIDDEN_PATH.test(path) && !NODE_PTY_PATH.test(path);
const NOTICE_PREFIXES = ['licenses/', 'web/', 'pages/', 'templates/', 'host/node_modules/node-pty/'];

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function desktopTarget(platform = process.platform, arch = process.arch, mode = 'pack') {
  const windows = platform === 'win32';
  const installer = windows ? 'win' : 'deb';
  if (arch !== 'x64' || (!windows && platform !== 'linux') || (mode !== 'pack' && mode !== installer)) {
    throw Error(`不支持在 ${platform} ${arch} 上构建 ${mode}，请使用对应的 Linux 或 Windows x64 主机`);
  }
  return {
    platform,
    arch: windows ? 'x64' : 'amd64',
    unpacked: windows ? 'win-unpacked' : 'linux-unpacked',
    selector: windows ? '--win' : '--linux',
    suffix: windows ? '_x64.exe' : '_amd64.deb',
  };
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

function readElectronVersion() {
  const file = join(REPO_ROOT, 'node_modules', 'electron', 'package.json');
  if (!existsSync(file)) throw Error('未找到 electron 安装，请先在仓库根执行 npm install');
  return JSON.parse(readFileSync(file, 'utf8')).version;
}

/** 确保 Electron 的惰性二进制安装已经完成，供打包与解包验证使用。 */
export function ensureElectronBinary() {
  const electronDir = join(REPO_ROOT, 'node_modules', 'electron');
  const pathFile = join(electronDir, 'path.txt');
  const readPath = () => {
    if (!existsSync(pathFile)) return '';
    return readFileSync(pathFile, 'utf8').trim();
  };
  let executable = join(electronDir, 'dist', readPath() || 'electron');
  if (!existsSync(executable)) {
    createRequire(import.meta.url)('electron');
    executable = join(electronDir, 'dist', readPath() || 'electron');
  }
  if (!existsSync(executable)) {
    throw Error('Electron 二进制未安装，请重新执行 npm install 并确认网络可用');
  }
  return executable;
}

function assertNoSymlinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) throw Error('源目录包含符号链接：' + full);
    if (entry.isDirectory()) assertNoSymlinks(full);
  }
}

function copyTemplates() {
  const source = join(REPO_ROOT, 'templates');
  const target = join(RESOURCES_DIR, 'templates');
  assertNoSymlinks(source);
  const copied = [];
  const walk = (from, to, rel) => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const fromPath = join(from, entry.name);
      const toPath = join(to, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        mkdirSync(toPath, { recursive: true });
        walk(fromPath, toPath, relPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        throw Error('模板目录包含非 JSON 条目：' + relPath);
      }
      copyFileSync(fromPath, toPath);
      copied.push(relPath);
    }
  };
  walk(source, target, '');
  if (!copied.some((file) => file.startsWith('projects/')) || !copied.some((file) => file.startsWith('agents/'))) {
    throw Error('模板资源不完整');
  }
  return copied.sort();
}

function copyNodePty() {
  const source = join(REPO_ROOT, 'node_modules', 'node-pty');
  const target = join(RESOURCES_DIR, 'host', 'node_modules', 'node-pty');
  if (!existsSync(source)) throw Error('缺少 node-pty 依赖，请先执行 npm ci');
  const copied = [];
  const copy = (rel) => {
    const from = join(source, ...rel.split('/'));
    const to = join(target, ...rel.split('/'));
    if (!existsSync(from)) return;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    copied.push(rel);
  };
  copy('package.json');
  copy('LICENSE');
  const walk = (dir, rel) => {
    for (const entry of readdirSync(join(source, ...dir.split('/')), { withFileTypes: true })) {
      const next = [...dir.split('/'), entry.name];
      const relPath = next.join('/');
      if (entry.isDirectory()) {
        if (entry.name === 'tests' || entry.name.startsWith('.')) continue;
        walk(relPath, relPath);
        continue;
      }
      if (!entry.isFile() || !/\.js$/.test(entry.name) || /\.test\.js$/.test(entry.name)) continue;
      copy(relPath);
    }
  };
  walk('lib', 'lib');
  const release = join(source, 'build', 'Release');
  if (existsSync(release)) {
    for (const entry of readdirSync(release, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.') || /\.(?:map|mk|Makefile)$/.test(entry.name)) continue;
      copy('build/Release/' + entry.name);
    }
  }
  if (!copied.some((entry) => entry.startsWith('build/Release/') || entry.startsWith('prebuilds/')))
    throw Error('node-pty 缺少目标平台的原生模块，请在本机重新安装依赖');
  return copied;
}

function copyWeb() {
  const source = join(REPO_ROOT, 'dist');
  const target = join(RESOURCES_DIR, 'web');
  if (!existsSync(join(source, 'index.html'))) {
    throw Error('根 dist 缺少 index.html，请先完成 Web 构建');
  }
  assertNoSymlinks(source);
  const copied = [];
  const walk = (from, to, rel) => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const fromPath = join(from, entry.name);
      const toPath = join(to, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        mkdirSync(toPath, { recursive: true });
        walk(fromPath, toPath, relPath);
        continue;
      }
      if (!entry.isFile()) throw Error('Web 构建产物包含非普通文件：' + relPath);
      if (FORBIDDEN_PATH.test(relPath) || entry.name.startsWith('.')) continue;
      copyFileSync(fromPath, toPath);
      copied.push(relPath);
    }
  };
  walk(source, target, '');
  if (!copied.includes('index.html')) throw Error('Web 资源缺少 index.html');
  return copied.sort();
}

function copyPages() {
  const source = join(APP_DIR, 'pages');
  const target = join(RESOURCES_DIR, 'pages');
  mkdirSync(target, { recursive: true });
  const expected = ['loading.html', 'fault.html', 'index.html', 'fault.js', 'chrome.js', 'pages.css'];
  for (const name of expected) {
    const from = join(source, name);
    if (!existsSync(from)) throw Error('页面资源缺失：' + name);
    copyFileSync(from, join(target, name));
  }
  return expected;
}

function copyIcons() {
  const source = join(APP_DIR, 'assets', 'icons');
  const target = join(RESOURCES_DIR, 'icons');
  mkdirSync(target, { recursive: true });
  const copied = [];
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\d+x\d+\.png$/.test(entry.name)) continue;
    copyFileSync(join(source, entry.name), join(target, entry.name));
    copied.push(entry.name);
  }
  if (!copied.includes('512x512.png')) throw Error('缺少 512x512 应用图标');
  return copied.sort();
}

function licenseFiles(packageDir) {
  return readdirSync(packageDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^(licen[cs]e|copying)(\..*)?$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function bundledPackageNames(metafiles) {
  const names = new Set();
  for (const metafile of metafiles) {
    if (!metafile) continue;
    for (const input of Object.keys(metafile.inputs)) {
      const normalized = input.replaceAll('\\', '/');
      const index = normalized.lastIndexOf('node_modules/');
      if (index < 0) continue;
      const rest = normalized.slice(index + 'node_modules/'.length);
      const parts = rest.split('/');
      if (!parts[0]) continue;
      names.add(parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
    }
  }
  return [...names].sort();
}

function writeLicenses(metafiles, extras = []) {
  const target = join(RESOURCES_DIR, 'licenses');
  mkdirSync(target, { recursive: true });
  const electronDir = join(REPO_ROOT, 'node_modules', 'electron');
  const electronFiles = [
    { name: 'LICENSE', source: join(electronDir, 'LICENSE'), target: 'electron-LICENSE.txt' },
    {
      name: 'LICENSES.chromium.html',
      source: join(electronDir, 'dist', 'LICENSES.chromium.html'),
      target: 'chromium-LICENSES.html',
    },
  ];
  for (const file of electronFiles) {
    const source = file.source;
    if (existsSync(source)) {
      copyFileSync(source, join(target, file.target));
    }
  }
  const electronVersion = readElectronVersion();
  const names = [...new Set([...bundledPackageNames(metafiles), ...extras])].sort();
  const rows = [`| electron | ${electronVersion} | MIT |`];
  const texts = [
    '# 织序 Weave 桌面版第三方组件声明',
    '',
    '本应用自身许可证未在仓库中声明；本文件汇总随包分发的第三方组件许可证信息。',
    'Electron 与 Chromium 的许可证文本分别见 `electron-LICENSE.txt` 与 `chromium-LICENSES.html`。',
    '',
    '| 包 | 版本 | 声明许可证 |',
    '| --- | --- | --- |',
  ];
  let missing = 0;
  for (const name of names) {
    const packageDir = join(REPO_ROOT, 'node_modules', ...name.split('/'));
    const manifestPath = join(packageDir, 'package.json');
    if (!existsSync(manifestPath)) {
      rows.push(`| ${name} | 未知 | 未知 |`);
      texts.push(`\n===== ${name}（未找到 package.json） =====\n`);
      missing += 1;
      continue;
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const license =
      typeof manifest.license === 'string'
        ? manifest.license
        : manifest.license && typeof manifest.license.type === 'string'
          ? manifest.license.type
          : 'UNKNOWN';
    rows.push(`| ${name} | ${manifest.version ?? '未知'} | ${license} |`);
    texts.push(`\n===== ${name}@${manifest.version ?? '未知'} (${license}) =====\n`);
    const files = licenseFiles(packageDir);
    if (files.length === 0) {
      texts.push('未找到许可证文件，见 package.json 元数据。\n');
      missing += 1;
      continue;
    }
    for (const file of files) {
      texts.push(`\n--- ${file} ---\n`);
      texts.push(readFileSync(join(packageDir, file), 'utf8'));
      texts.push('\n');
    }
  }
  writeFileSync(join(target, 'THIRD-PARTY-NOTICES.md'), [...texts.slice(0, 7), ...rows, ...texts.slice(7)].join('\n'));
  return { count: names.length + 1, missing };
}

function walkFiles(base, current = base, out = []) {
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(current, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw Error('资源目录包含符号链接：' + relative(base, full));
    if (stat.isDirectory()) {
      walkFiles(base, full, out);
      continue;
    }
    if (!stat.isFile()) throw Error('资源目录包含非普通文件：' + relative(base, full));
    out.push(relative(base, full).split(sep).join('/'));
  }
  return out;
}

function assertOnlyAllowedImports(result, label, allowed = []) {
  const builtins = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
  for (const output of Object.values(result.metafile.outputs)) {
    for (const imported of output.imports ?? []) {
      if (!imported.external) continue;
      const path = imported.path;
      const bare = path.replace(/^node:/, '');
      if (path.startsWith('node:') || builtins.has(bare) || allowed.includes(path)) continue;
      throw Error(`${label} 存在未打包的外部依赖：${path}`);
    }
  }
}

function assertNoBuildTools(result, label) {
  for (const input of Object.keys(result.metafile.inputs)) {
    const normalized = input.replaceAll('\\', '/');
    if (
      normalized.includes('node_modules/tsx/') ||
      normalized.includes('node_modules/vite/') ||
      normalized.includes('packages/tool-file/src/worker.mjs')
    ) {
      throw Error(`${label} 依赖了开发工具或源码 Worker：${input}`);
    }
  }
}

function scanForPrivatePaths() {
  const needles = [REPO_ROOT, homedir()].filter((value) => value.length > 1)
    .flatMap((path) => process.platform === 'win32'
      ? [path, path.replaceAll('\\', '/'), path.replaceAll('\\', '\\\\')] : [path]);
  const textExtensions = /\.(?:m?js|cjs|json|html|css|sql|txt)$/;
  for (const rel of walkFiles(RESOURCES_DIR)) {
    if (rel === 'manifest.json') continue;
    if (NOTICE_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
    if (!textExtensions.test(rel)) continue;
    const text = readFileSync(join(RESOURCES_DIR, rel), 'utf8');
    for (const needle of needles) {
      if (text.includes(needle)) throw Error(`资源包含构建机路径：${rel}`);
    }
  }
}

function normalizePermissions() {
  if (process.platform === 'win32') return;
  const walk = (dir) => {
    chmodSync(dir, 0o755);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) chmodSync(full, 0o644);
    }
  };
  walk(BUILD_DIR);
}

function buildManifest(metafiles) {
  const files = walkFiles(RESOURCES_DIR).filter((file) => file !== 'manifest.json');
  for (const rel of files) {
    if (forbiddenResource(rel)) throw Error('资源包含禁止打包的路径：' + rel);
    if (!ALLOWED_RESOURCE_PATTERNS.some((pattern) => pattern.test(rel))) {
      throw Error('资源不在允许清单内：' + rel);
    }
    if (rel.split('/').some((segment) => segment.startsWith('.'))) {
      throw Error('资源包含隐藏文件：' + rel);
    }
  }
  const required = [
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
  ];
  for (const rel of required) {
    if (!files.includes(rel)) throw Error('缺少必需资源：' + rel);
  }
  const webFiles = files.filter((file) => file.startsWith('web/'));
  if (!webFiles.some((file) => file.endsWith('.js')) || !webFiles.some((file) => file.endsWith('.css'))) {
    throw Error('Web 资源缺少脚本或样式');
  }
  const indexHtml = readFileSync(join(RESOURCES_DIR, 'web', 'index.html'), 'utf8');
  for (const match of indexHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
    const asset = 'web' + match[1];
    if (!files.includes(asset)) throw Error('Web 入口引用了缺失资源：' + match[1]);
  }
  const manifest = {
    format: 1,
    protocolVersion: 1,
    app: {
      name: APP_IDENTITY.productName,
      packageName: APP_IDENTITY.packageName,
      executable: APP_IDENTITY.executableName,
      desktopName: APP_IDENTITY.desktopName,
      appId: APP_IDENTITY.appId,
      version: APP_VERSION,
    },
    platform: process.platform,
    arch: desktopTarget().arch,
    electronVersion: readElectronVersion(),
    files: files.sort().map((rel) => {
      const buffer = readFileSync(join(RESOURCES_DIR, rel));
      return { path: rel, size: buffer.length, sha256: sha256(buffer) };
    }),
  };
  writeFileSync(join(RESOURCES_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { manifest, files };
}

export function verifyStage(stageDir = BUILD_DIR) {
  const stagePackage = JSON.parse(readFileSync(join(stageDir, 'package.json'), 'utf8'));
  const resources = join(stageDir, 'resources');
  const manifestPath = join(resources, 'manifest.json');
  if (!existsSync(manifestPath)) throw Error('缺少资源清单 manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.format !== 1) throw Error('资源清单格式不正确');
  if (manifest.protocolVersion !== 1) throw Error('资源清单协议版本不正确');
  if (manifest.platform !== process.platform || manifest.arch !== desktopTarget().arch) {
    throw Error('资源清单平台或架构不正确');
  }
  for (const [key, value] of Object.entries(APP_IDENTITY)) {
    const actual = key === 'productName' ? manifest.app?.name : manifest.app?.[key === 'appId' ? 'appId' : key === 'executableName' ? 'executable' : key];
    if (actual !== value) throw Error(`资源清单应用标识不一致：${key}`);
  }
  if (manifest.app?.version !== stagePackage.version || manifest.app?.version !== APP_VERSION) {
    throw Error('资源清单版本与桌面包版本不一致');
  }
  if (stagePackage.name !== APP_IDENTITY.packageName || stagePackage.main !== 'main/main.cjs') {
    throw Error('桌面暂存 package.json 不符合预期');
  }
  if (stagePackage.desktopName !== APP_IDENTITY.desktopName) {
    throw Error('桌面暂存 package.json 缺少 desktopName');
  }
  if (manifest.electronVersion !== readElectronVersion()) {
    throw Error('资源清单 Electron 版本与安装版本不一致');
  }
  const listed = new Set();
  for (const entry of manifest.files ?? []) {
    if (typeof entry.path !== 'string' || entry.path.includes('..')) {
      throw Error('资源清单包含非法路径');
    }
    if (listed.has(entry.path)) throw Error('资源清单包含重复路径：' + entry.path);
    listed.add(entry.path);
    if (forbiddenResource(entry.path)) throw Error('资源清单包含禁止路径：' + entry.path);
    const full = join(resources, ...entry.path.split('/'));
    if (!existsSync(full)) throw Error('资源清单条目不存在：' + entry.path);
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('资源清单条目不是普通文件：' + entry.path);
    const buffer = readFileSync(full);
    if (buffer.length !== entry.size || sha256(buffer) !== entry.sha256) {
      throw Error('资源清单校验失败：' + entry.path);
    }
  }
  const actual = walkFiles(resources).filter((file) => file !== 'manifest.json');
  if (actual.length !== listed.size) throw Error('资源目录存在清单外文件');
  for (const file of actual) if (!listed.has(file)) throw Error('资源目录存在清单外文件：' + file);
  return manifest;
}

export async function buildDesktop(options = {}) {
  const check = options.check ?? true;
  const web = options.web ?? true;
  const electronVersion = readElectronVersion();
  desktopTarget();
  ensureElectronBinary();
  // 直接执行 JS 入口，在 Windows 上无需通过 shell 运行 .cmd 包装器。
  if (check) run(process.execPath, [join(REPO_ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit']);
  if (web) run(process.execPath, [join(REPO_ROOT, 'node_modules/vite/bin/vite.js'), 'build']);
  else if (!existsSync(join(REPO_ROOT, 'dist', 'index.html')))
    throw Error('未指定跳过 Web 构建，但根 dist 不存在');

  rmSync(BUILD_DIR, { recursive: true, force: true });
  mkdirSync(join(BUILD_DIR, 'main'), { recursive: true });
  mkdirSync(join(BUILD_DIR, 'preload'), { recursive: true });
  mkdirSync(join(RESOURCES_DIR, 'host'), { recursive: true });

  const mainResult = await build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [join(APP_DIR, 'src', 'main', 'main.ts')],
    outfile: join(BUILD_DIR, 'main', 'main.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
  });
  const preloadResult = await build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [join(APP_DIR, 'src', 'preload', 'preload.ts')],
    outfile: join(BUILD_DIR, 'preload', 'preload.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
  });
  const hostResult = await build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [join(APP_DIR, 'src', 'host', 'main.ts')],
    outfile: join(RESOURCES_DIR, 'host', 'host.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire as __weaveCreateRequire } from 'node:module';\nconst require = __weaveCreateRequire(import.meta.url);",
    },
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
  });
  const workerResult = await build({
    absWorkingDir: REPO_ROOT,
    stdin: {
      contents: `
        import { workerData, parentPort } from 'node:worker_threads';
        import { search } from './packages/tool-file/src/search.ts';
        try {
          parentPort?.postMessage({ page: await search(...workerData) });
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error
            ? String(error.code)
            : error instanceof Error
              ? error.message
              : 'SEARCH_FAILED';
          parentPort?.postMessage({ error: code });
        }
      `,
      resolveDir: REPO_ROOT,
      loader: 'ts',
      sourcefile: 'host-worker-entry.ts',
    },
    outfile: join(RESOURCES_DIR, 'host', 'worker.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire as __weaveCreateRequire } from 'node:module';\nconst require = __weaveCreateRequire(import.meta.url);",
    },
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
  });
  assertOnlyAllowedImports(mainResult, 'main', ['electron']);
  assertOnlyAllowedImports(preloadResult, 'preload', ['electron']);
  assertOnlyAllowedImports(hostResult, 'host');
  assertOnlyAllowedImports(workerResult, 'worker');
  assertNoBuildTools(hostResult, 'host');
  assertNoBuildTools(workerResult, 'worker');

  copyFileSync(
    join(REPO_ROOT, 'packages', 'dao', 'src', '001.sql'),
    join(RESOURCES_DIR, 'host', '001.sql'),
  );
  const templateFiles = copyTemplates();
  const ptyFiles = copyNodePty();
  const webFiles = copyWeb();
  const pageFiles = copyPages();
  const iconFiles = copyIcons();
  const licenses = writeLicenses(
    [
      mainResult.metafile,
      preloadResult.metafile,
      hostResult.metafile,
      workerResult.metafile,
    ],
    ['node-pty'],
  );

  const stagePackage = {
    name: APP_IDENTITY.packageName,
    productName: APP_IDENTITY.packageName,
    desktopName: APP_IDENTITY.desktopName,
    version: APP_VERSION,
    description: '织序 Weave 桌面应用（工作台外壳与 Host 进程）',
    main: 'main/main.cjs',
    homepage: 'https://github.com/grassblock233/agent-workflow',
    author: { name: 'Weave Maintainers', email: 'weave-maintainers@localhost' },
    license: 'UNLICENSED',
    private: true,
  };
  writeFileSync(join(BUILD_DIR, 'package.json'), JSON.stringify(stagePackage, null, 2) + '\n');

  normalizePermissions();
  scanForPrivatePaths();
  const { manifest } = buildManifest([
    mainResult.metafile,
    preloadResult.metafile,
    hostResult.metafile,
    workerResult.metafile,
  ]);
  normalizePermissions();
  verifyStage(BUILD_DIR);
  return {
    buildDir: BUILD_DIR,
    resourcesDir: RESOURCES_DIR,
    version: APP_VERSION,
    electronVersion,
    templateFiles: templateFiles.length,
    webFiles: webFiles.length,
    pageFiles: pageFiles.length,
    iconFiles: iconFiles.length,
    bundledPackages: licenses.count,
    missingLicenseFiles: licenses.missing,
    manifest,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const args = process.argv.slice(2);
  try {
    const result = await buildDesktop({
      check: !args.includes('--skip-check'),
      web: !args.includes('--skip-web'),
    });
    console.log(
      `桌面构建完成：${relative(REPO_ROOT, result.buildDir)}（${result.manifest.files.length} 个资源，Electron ${result.electronVersion}）`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
