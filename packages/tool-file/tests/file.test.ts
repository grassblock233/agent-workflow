import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, writeFile, rm, mkdir, symlink, unlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { batch, dispatch, Registry, type Result } from '@weave/tool';
import { createFileTools } from '@weave/tool-file';
async function setup(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'weave 笔记 '));
  const cwd = join(root, 'work');
  await mkdir(cwd);
  t.after(() => rm(root, { recursive: true, force: true }));
  const r = new Registry(createFileTools({ cwd }));
  const run = async (name: string, args: object, registry = r, budget = 100000) => {
    const b = batch(registry, [{ name, id: '1', arguments: args }], budget);
    await dispatch(b, registry);
    return b.entries[0];
  };
  return { root, cwd, r, run };
}
function data(r?: Result) {
  assert.equal(r?.status, 'success', JSON.stringify(r)?.slice(0, 250));
  return r.data as any;
}
test('UTF-8 续读按码点，文件变更和错误编码可区分', async (t) => {
  const { cwd, run } = await setup(t);
  const path = '笔记.txt';
  const title = '🍎'.repeat(5100);
  await writeFile(join(cwd, path), '\ufeff' + title + '\r\n结束');
  const first = data((await run('read_file', { path })).result);
  const second = data((await run('read_file', { path, ...first.next })).result);
  const third = data((await run('read_file', { path, ...second.next, limit: 1 })).result);
  assert.equal([...first.lines, ...second.lines, ...third.lines].join(''), title);
  assert.match((await run('read_file', { path }, undefined, 0)).modelContent!, /未展示/);
  await writeFile(join(cwd, path), 'changed');
  assert.match((await run('read_file', { path, ...first.next })).modelContent!, /SOURCE_CHANGED/);
  await writeFile(join(cwd, path), Buffer.from([255]));
  assert.match((await run('read_file', { path })).modelContent!, /UNSUPPORTED_ENCODING/);
});
test('混合换行与 BOM 保持，多路径预检，反向竞争只写一次', async (t) => {
  const { cwd, run } = await setup(t);
  const read = () => readFile(join(cwd, 'a'), 'utf8');
  for (const p of ['a', 'b']) await writeFile(join(cwd, p), '\ufeffx\ny\r\nz');
  const patch = (...paths: string[]) =>
    run('apply_patch', {
      patch:
        '*** Begin Patch\n' +
        paths.map((p) => '*** Update File: ' + p + '\n@@\n-y\n+Y\n').join('') +
        '*** End Patch',
    });
  assert.equal((await patch('a', 'bad')).result?.status, 'error');
  assert.equal((await patch('a', './a')).result?.status, 'error');
  assert.equal(await read(), '\ufeffx\ny\r\nz');
  assert.deepEqual(
    (await Promise.all([patch('a', 'b'), patch('b', 'a')])).map((e) => e.result?.status).sort(),
    ['error', 'success'],
  );
  assert.equal(await read(), '\ufeffx\nY\r\nz');
  const move = await run('apply_patch', {
    patch: '*** Begin Patch\n*** Update File: a\n*** Move to: c\n*** End Patch',
  });
  assert.equal(move.result?.status, 'success');
  assert.equal(await readFile(join(cwd, 'c'), 'utf8'), '\ufeffx\nY\r\nz');
});
test('拒绝越界、只读、审批后目标替换', async (t) => {
  const { root, cwd, r, run } = await setup(t);
  const link = join(cwd, 'link');
  const attach = (path: string) => symlink(path, link, 'junction');
  await attach(root);
  assert.match(
    (await run('write_file', { path: 'link/x', content: 'no' })).modelContent!,
    /FORBIDDEN_PATH/,
  );
  const ro = new Registry(createFileTools({ cwd, writable: false }));
  assert.match(
    (await run('write_file', { path: 'x', content: 'no' }, ro)).modelContent!,
    /FORBIDDEN_PATH/,
  );
  await unlink(link);
  await mkdir(join(cwd, 'other'));
  await attach(cwd);
  const b = batch(r, [{ name: 'write_file', id: 'a', arguments: { path: 'link/x', content: 'no' } }]);
  assert.equal(await dispatch(b, r, { policy: () => 'ask' }), 'waiting');
  await unlink(link);
  await attach(join(cwd, 'other'));
  await dispatch(b, r, { settle: () => ({ approved: true }) });
  assert.match(b.entries[0].modelContent!, /TARGET_CHANGED/);
});
test('搜索忽略规则、同一行多个匹配、长片段、源变化与 Worker 超时', async (t) => {
  const { cwd, run } = await setup(t);
  await writeFile(join(cwd, '.gitignore'), 'skip.txt\n');
  await writeFile(join(cwd, 'skip.txt'), 'Title');
  await writeFile(join(cwd, 'a.txt'), 'Title title\n' + 'x'.repeat(31000) + 'title');
  const result = await run('glob', { pattern: '*.txt' });
  assert.equal(result.modelContent, 'a.txt\n');
  const args = { pattern: 'title', ignoreCase: true, limit: 1 };
  const first = await run('grep', args);
  assert.match(first.modelContent!, /a.txt:1:0/);
  const cursor = first.modelContent!.split('cursor=')[1];
  const second = await run('grep', { ...args, cursor });
  assert.match(second.modelContent!, /a.txt:1:6/);
  const long = await run('grep', { ...args, cursor: second.modelContent!.split('cursor=')[1] });
  assert.ok(Array.from(long.modelContent!).length <= 30000);
  assert.match(long.modelContent!, /cursor=/);
  const last = await run('grep', { ...args, cursor: long.modelContent!.split('cursor=')[1] });
  assert.match(last.modelContent!, /title\n$/);
  await writeFile(join(cwd, 'a.txt'), 'changed');
  assert.match((await run('grep', { ...args, cursor })).modelContent!, /SOURCE_CHANGED/);
  const fast = new Registry(createFileTools({ cwd, timeout: 1 }));
  assert.match((await run('grep', args, fast)).modelContent!, /SEARCH_TIMEOUT/);
  assert.match((await run('read_file', { path: 'a.txt' })).modelContent!, /changed/);
});

test('Agent 可显式读取和搜索外部路径，工作流仍受工作目录约束', async (t) => {
  const { root, cwd, run } = await setup(t);
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'other.ts'), 'external');
  await symlink(outside, join(cwd, 'link'), 'junction');
  const workflow = new Registry(createFileTools({ cwd }, undefined, 'workflow'));
  const agent = new Registry(createFileTools({ cwd, writable: false }));
  for (const path of [outside, '../outside', 'link']) {
    const file = join(path, 'other.ts');
    assert.deepEqual(data((await run('read_file', { path: file }, agent)).result).lines, ['external']);
    assert.match((await run('read_file', { path: file }, workflow)).modelContent!, /FORBIDDEN_PATH/);
    for (const [name, pattern] of [['glob', '*.ts'], ['grep', 'external']]) {
      assert.match((await run(name, { path, pattern }, agent)).modelContent!, /\.\.\/outside\/other.ts/);
      assert.match((await run(name, { path, pattern }, workflow)).modelContent!, /FORBIDDEN_PATH/);
    }
  }
  assert.deepEqual(data((await run('glob', { pattern: '*.ts' })).result).rows, []);
  const missing = await run('read_file', { path: 'other.ts' });
  assert.match(missing.modelContent!, /ENOENT/);
  assert.ok(missing.modelContent?.includes(JSON.stringify(cwd)));
  assert.match((await run('read_file', { path: '../outside/missing' })).modelContent!, /ENOENT/);
});

test('外部文件仍受宿主读取权限约束', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
  const { root, run } = await setup(t);
  const path = join(root, 'private');
  await writeFile(path, 'hidden');
  await chmod(path, 0);
  assert.match((await run('read_file', { path })).modelContent!, /EACCES/);
});

test('Agent 不可新建、覆盖、修改、删除外部文件或跨界移动', async (t) => {
  const { root, cwd, run } = await setup(t);
  await writeFile(join(root, 'other'), 'old');
  await writeFile(join(cwd, 'local'), 'local');
  for (const path of ['../new', join(root, 'other')])
    assert.match((await run('write_file', { path, content: 'new' })).modelContent!, /FORBIDDEN_PATH/);
  for (const op of [
    '*** Delete File: ../other',
    '*** Update File: ../other\n@@\n-old\n+new',
    '*** Update File: ../other\n*** Move to: moved',
    '*** Update File: local\n*** Move to: ../moved',
  ]) {
    const patch = '*** Begin Patch\n' + op + '\n*** End Patch';
    assert.match((await run('apply_patch', { patch })).modelContent!, /FORBIDDEN_PATH/);
  }
  for (const path of ['.git/config', '.weave/settings'])
    assert.match((await run('write_file', { path, content: '' })).modelContent!, /PROTECTED_PATH/);
  assert.equal(await readFile(join(root, 'other'), 'utf8'), 'old');
  assert.equal(await readFile(join(cwd, 'local'), 'utf8'), 'local');
});

test('grep 跨块解码、跨块 CRLF 和末行匹配保留行号与上下文', async (t) => {
  const { cwd, run } = await setup(t);
  const block = 64 * 1024;
  const prefix = 'x\n'.repeat(block / 2 - 1);
  const first = prefix + '🍎connection.fetch.register\r\n';
  const padding = 'y'.repeat(2 * block - Buffer.byteLength(first) - 1);
  await writeFile(join(cwd, 'a.ts'), first + padding + '\r\nbefore\r\nsettings.section');
  const hit = await run('grep', { pattern: 'connection\\.fetch\\.register', regex: true });
  assert.equal(hit.modelContent, 'a.ts:32768:2: 🍎connection.fetch.register\n');
  const last = await run('grep', { pattern: 'settings\\.section', regex: true, context: 1 });
  assert.equal(last.modelContent, 'a.ts:32771:0: before\nsettings.section\n');
});

test('grep 无效正则提示改用字面量，保留原始查询语义', async (t) => {
  const { cwd, run } = await setup(t);
  await writeFile(join(cwd, 'example.txt'), 'className="example"');
  const bad = await run('grep', { pattern: String.raw`className=\"`, regex: true });
  assert.match(bad.modelContent!, /INVALID_PATTERN.*regex=false/);
  const good = await run('grep', { pattern: 'className="', regex: false });
  assert.match(good.modelContent!, /example.txt/);
});
