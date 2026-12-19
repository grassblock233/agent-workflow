import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_IDENTITY, REPO_ROOT } from './build.mjs';
import {
  ensureDesktopDirectories,
  hostPathsFor,
  resolveXdgPaths,
} from '../src/main/paths.ts';
import { spawnHostProcess } from '../src/main/host-process.ts';
import { HostSession } from '../src/main/host-session.ts';
import { openHostSession } from '../src/shared/host-http.ts';

function runProbe(executable, args, cwd) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) {
        reject(Error(`探针失败（退出码 ${code}）：${stderr.slice(-1000)}`));
        return;
      }
      const lines = stdout.trim().split('\n');
      try {
        resolvePromise(JSON.parse(lines[lines.length - 1]));
      } catch (error) {
        reject(Error('探针输出无法解析：' + error.message));
      }
    });
  });
}

function versionAtLeast(version, minimum) {
  const parse = (value) => value.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const actual = parse(version);
  const required = parse(minimum);
  for (let index = 0; index < 3; index += 1) {
    if ((actual[index] ?? 0) > (required[index] ?? 0)) return true;
    if ((actual[index] ?? 0) < (required[index] ?? 0)) return false;
  }
  return true;
}

async function withHost(executable, entry, generation, paths, templates) {
  const credential = randomBytes(32).toString('hex');
  const session = new HostSession({
    generation,
    paths: hostPathsFor(paths, templates),
    credential,
    limits: { active: 4, nodes: 8, models: 4 },
    spawn: () =>
      spawnHostProcess({
        executable,
        entry,
        generation,
        cwd: paths.dataDir,
        envSource: process.env,
      }),
    verifyReady: async (ready) => {
      await openHostSession(ready.address, credential, { timeoutMs: 3000 });
    },
  });
  const ready = await session.start();
  await openHostSession(ready.address, credential, { timeoutMs: 3000 });
  const prepared = await session.prepareStop();
  await session.stop(prepared.token);
  return ready;
}

async function main() {
  const unpacked = join(REPO_ROOT, 'release', 'desktop', 'linux-unpacked');
  const executable = join(unpacked, APP_IDENTITY.executableName);
  const resources = join(unpacked, 'resources');
  if (!existsSync(executable)) {
    throw Error('未找到解包应用，请先运行 npm run desktop:pack');
  }
  const templatePath = join(resources, 'templates', 'projects', 'blank.json');
  if (!existsSync(templatePath)) throw Error('解包应用缺少模板资源');

  const root = mkdtempSync(join(tmpdir(), 'weave-p0a-'));
  try {
    const probeFile = join(root, 'runtime-probe.mjs');
    writeFileSync(
      probeFile,
      `
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const templatePath = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), 'weave-p0a-db-'));
const file = join(dir, 'probe.sqlite');
try {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO probe (value) VALUES (?)').run('weave');
  db.exec('COMMIT');
  db.close();
  const reopened = new DatabaseSync(file);
  const row = reopened.prepare('SELECT value FROM probe WHERE id = 1').get();
  reopened.close();
  const template = JSON.parse(readFileSync(templatePath, 'utf8'));
  console.log(JSON.stringify({
    node: process.versions.node,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    sqlite: process.versions.sqlite,
    value: row.value,
    templateId: template.id,
  }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`,
    );
    const runtime = await runProbe(executable, [probeFile, templatePath], root);
    if (!versionAtLeast(runtime.node, '22.13.0')) {
      throw Error(`Electron Node 版本过低：${runtime.node}`);
    }
    if (runtime.value !== 'weave' || runtime.templateId !== 'blank') {
      throw Error('SQLite 重开读取或模板读取结果不正确');
    }

    const home = join(root, 'home');
    const paths = resolveXdgPaths({}, home);
    ensureDesktopDirectories(paths);
    const hostEntry = join(resources, 'host', 'host.mjs');
    const first = await withHost(
      executable,
      hostEntry,
      randomUUID(),
      paths,
      join(resources, 'templates'),
    );
    const second = await withHost(
      executable,
      hostEntry,
      randomUUID(),
      paths,
      join(resources, 'templates'),
    );
    console.log(
      JSON.stringify(
        {
          electron: runtime.electron,
          node: runtime.node,
          chrome: runtime.chrome,
          sqlite: runtime.sqlite,
          sqliteRoundTrip: runtime.value,
          templateId: runtime.templateId,
          hostReady: { port: first.port, recovery: first.recovery },
          hostReopen: { port: second.port, recovery: second.recovery },
          executable: resolve(executable),
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
