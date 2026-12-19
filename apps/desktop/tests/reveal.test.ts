import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { resolveReveal, type RevealHost } from '../src/main/reveal';
import { validateRevealItem } from '../src/main/bridge-validation';

const PROJECT_ID = 'project-1';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'weave reveal '));
  mkdirSync(join(root, '.weave', 'runs'), { recursive: true });
  mkdirSync(join(root, '.weave', 'specs'), { recursive: true });
  writeFileSync(join(root, '.weave', 'project.json'), JSON.stringify({ id: PROJECT_ID }), 'utf8');
  const runFile = join(root, '.weave', 'runs', 'run-1.json');
  writeFileSync(runFile, '{"id":"run-1"}\n', 'utf8');
  const artifact = join(root, '.weave', 'specs', 'design.md');
  writeFileSync(artifact, '# design\n', 'utf8');
  const logDir = join(root, 'logs');
  mkdirSync(logDir);
  return { root: realpathSync(root), runFile: realpathSync(runFile), artifact: realpathSync(artifact), logDir: realpathSync(logDir) };
}

function hostFor(root: string, options: { manifest?: boolean; missing?: boolean } = {}): RevealHost {
  return {
    async project(projectId) {
      if (options.missing) return { ok: false, code: 'PROJECT_NOT_FOUND' };
      if (projectId !== PROJECT_ID) return { ok: false, code: 'PROJECT_NOT_FOUND' };
      return { ok: true, path: root };
    },
    async target(projectId, query) {
      if (options.missing) return { ok: false, code: 'REVEAL_PATH_NOT_FOUND' };
      if (projectId !== PROJECT_ID) return { ok: false, code: 'PROJECT_NOT_FOUND' };
      if (query.kind === 'run') {
        if (query.runId === 'run-1') return { ok: true, path: join(root, '.weave', 'runs', 'run-1.json') };
        if (query.runId === 'escape') return { ok: true, path: '/etc/passwd' };
        return { ok: false, code: 'REVEAL_PATH_NOT_FOUND' };
      }
      if (query.artifactId === 'artifact-1') return { ok: true, path: join(root, '.weave', 'specs', 'design.md') };
      if (query.artifactId === 'virtual') return { ok: false, code: 'REVEAL_NOT_LOCAL' };
      return { ok: false, code: 'ARTIFACT_NOT_FOUND' };
    },
  };
}

test('定位日志目录与当前工程目录：只返回已核对真实路径', async () => {
  const fx = fixture();
  try {
    const log = await resolveReveal({
      item: { kind: 'log' },
      logDirectory: fx.logDir,
      host: undefined,
    });
    assert.deepEqual(log, { ok: true, kind: 'directory', path: fx.logDir });
    const project = await resolveReveal({
      item: { kind: 'project', projectId: PROJECT_ID },
      callerProjectId: PROJECT_ID,
      logDirectory: fx.logDir,
      host: hostFor(fx.root),
    });
    assert.deepEqual(project, { ok: true, kind: 'directory', path: fx.root });
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('未知工程、越权工程与目录越界均返回稳定错误码', async () => {
  const fx = fixture();
  try {
    const base = { logDirectory: fx.logDir, host: hostFor(fx.root) };
    assert.deepEqual(
      await resolveReveal({ ...base, item: { kind: 'project', projectId: 'other' }, callerProjectId: PROJECT_ID }),
      { ok: false, code: 'REVEAL_FORBIDDEN' },
    );
    assert.deepEqual(
      await resolveReveal({ ...base, item: { kind: 'project', projectId: PROJECT_ID }, callerProjectId: undefined }),
      { ok: false, code: 'REVEAL_FORBIDDEN' },
    );
    assert.deepEqual(
      await resolveReveal({ ...base, item: { kind: 'run', runId: 'run-1' }, callerProjectId: PROJECT_ID }),
      { ok: false, code: 'INVALID_ARGUMENT' },
    );
    assert.deepEqual(
      await resolveReveal({ ...base, item: { kind: 'run', projectId: PROJECT_ID }, callerProjectId: PROJECT_ID }),
      { ok: false, code: 'INVALID_ARGUMENT' },
    );
    assert.deepEqual(
      await resolveReveal({ ...base, item: { kind: 'delivery', projectId: PROJECT_ID }, callerProjectId: PROJECT_ID }),
      { ok: false, code: 'INVALID_ARGUMENT' },
    );
    // 不属于当前窗口登记的工程。
    assert.deepEqual(
      await resolveReveal({
        ...base,
        item: { kind: 'project', projectId: 'other' },
        callerProjectId: 'other',
      }),
      { ok: false, code: 'REVEAL_NOT_FOUND' },
    );
    // Host 不可用。
    assert.deepEqual(
      await resolveReveal({
        item: { kind: 'project', projectId: PROJECT_ID },
        callerProjectId: PROJECT_ID,
        logDirectory: fx.logDir,
        host: undefined,
      }),
      { ok: false, code: 'HOST_UNAVAILABLE' },
    );
    // Host 返回运行文件位于工程目录之外（如符号链接或错误解析）。
    assert.deepEqual(
      await resolveReveal({
        ...base,
        item: { kind: 'run', projectId: PROJECT_ID, runId: 'escape' },
        callerProjectId: PROJECT_ID,
      }),
      { ok: false, code: 'REVEAL_NOT_FOUND' },
    );
    // 未知文件。
    assert.deepEqual(
      await resolveReveal({
        ...base,
        item: { kind: 'run', projectId: PROJECT_ID, runId: 'missing' },
        callerProjectId: PROJECT_ID,
      }),
      { ok: false, code: 'REVEAL_NOT_FOUND' },
    );
    assert.deepEqual(
      await resolveReveal({ ...base, item: { kind: 'log' }, logDirectory: join(fx.root, 'missing-logs') }),
      { ok: false, code: 'REVEAL_NOT_FOUND' },
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('运行镜像与已写入交付文件按文件定位；虚拟交付项要求先下载', async () => {
  const fx = fixture();
  try {
    const base = { logDirectory: fx.logDir, callerProjectId: PROJECT_ID, host: hostFor(fx.root) };
    assert.deepEqual(
      await resolveReveal({ ...base, item: { kind: 'run', projectId: PROJECT_ID, runId: 'run-1' } }),
      { ok: true, kind: 'file', path: fx.runFile },
    );
    assert.deepEqual(
      await resolveReveal({
        ...base,
        item: { kind: 'delivery', projectId: PROJECT_ID, artifactId: 'artifact-1' },
      }),
      { ok: true, kind: 'file', path: fx.artifact },
    );
    assert.deepEqual(
      await resolveReveal({
        ...base,
        item: { kind: 'delivery', projectId: PROJECT_ID, artifactId: 'virtual' },
      }),
      { ok: false, code: 'REVEAL_NOT_LOCAL' },
    );
    assert.deepEqual(
      await resolveReveal({
        ...base,
        item: { kind: 'delivery', projectId: PROJECT_ID, artifactId: 'missing' },
      }),
      { ok: false, code: 'REVEAL_NOT_FOUND' },
    );
    // 工程清单身份不一致时拒绝。
    writeFileSync(join(fx.root, '.weave', 'project.json'), JSON.stringify({ id: 'other' }), 'utf8');
    assert.deepEqual(
      await resolveReveal({ ...base, item: { kind: 'project', projectId: PROJECT_ID } }),
      { ok: false, code: 'REVEAL_NOT_FOUND' },
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('定位参数校验拒绝未知种类、缺失标识与超长对象', () => {
  assert.deepEqual(validateRevealItem({ kind: 'delivery', projectId: 'p1', artifactId: 'a1' }), {
    kind: 'delivery',
    projectId: 'p1',
    artifactId: 'a1',
  });
  assert.deepEqual(validateRevealItem({ kind: 'run', projectId: 'p1', runId: 'r1' }), {
    kind: 'run',
    projectId: 'p1',
    runId: 'r1',
  });
  assert.equal(validateRevealItem({ kind: 'directory' }), null);
  assert.equal(validateRevealItem({ kind: 'delivery', artifactId: 'bad id' }), null);
  assert.equal(validateRevealItem({ kind: 'project', projectId: '' }), null);
  assert.equal(validateRevealItem({ kind: 'project', projectId: 'x'.repeat(129) }), null);
});
