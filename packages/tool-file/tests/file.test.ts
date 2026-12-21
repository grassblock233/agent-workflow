import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { batch, dispatch, Registry, type Result } from '@weave/tool';
import { createFileTools } from '@weave/tool-file';
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'weave 笔记 '));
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

test('读取以当前工作树为准，区分越界和文件缺失并提供纠正提示', async (t) => {
  const { root, cwd, run } = await setup(t);
  await writeFile(join(root, 'other.ts'), 'private-content');
  await writeFile(join(cwd, 'local.ts'), 'ok');
  for (const path of ['local.ts', join(cwd, 'local.ts')])
    assert.deepEqual(data((await run('read_file', { path })).result).lines, ['ok']);
  for (const [path, code] of [[join(root, 'other.ts'), 'FORBIDDEN_PATH'], ['other.ts', 'ENOENT']]) {
    const entry = await run('read_file', { path });
    assert.equal(entry.result?.status, 'error');
    assert.equal(entry.result.code, code);
    assert.ok(entry.modelContent?.includes(JSON.stringify(cwd)));
    assert.doesNotMatch(entry.modelContent!, /private-content/);
  }
});

test('grep 无效正则提示改用字面量，保留原始查询语义', async (t) => {
  const { cwd, run } = await setup(t);
  await writeFile(join(cwd, 'example.txt'), 'className="example"');
  const bad = await run('grep', { pattern: String.raw`className=\"`, regex: true });
  assert.match(bad.modelContent!, /INVALID_PATTERN.*regex=false/);
  const good = await run('grep', { pattern: 'className="', regex: false });
  assert.match(good.modelContent!, /example.txt/);
});
