import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { Service } from '../src/server/application/run-service.ts';
import { Records } from '../src/server/infrastructure/storage.ts';
import { workspaceDirectories } from '../src/server/infrastructure/workspace-directories.ts';

function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'weave-directories-'));
  const junctions: string[] = [];
  t.after(() => {
    for (const junction of junctions) rmdirSync(junction);
    rmSync(temp, {recursive: true, force: true});
  });
  const home = join(temp, 'home'), outside = join(temp, 'home-other');
  for (const path of [join(home, 'z-last'), join(home, 'a-first', '中文 空格'), outside]) mkdirSync(path, {recursive: true});
  writeFileSync(join(home, 'not-a-directory.txt'), 'not shown');
  return {
    home,
    outside,
    directories: workspaceDirectories(() => home),
    link(target: string, path: string, kind: 'dir' | 'junction') {
      symlinkSync(target, path, kind);
      if (kind === 'junction') junctions.push(path);
    }
  };
}

test('列出主目录、排序子目录，使用返回路径访问和选择嵌套空目录', t => {
  const {home, directories} = fixture(t);
  const root = directories.browse();
  assert.deepEqual(root, {path: '', parentPath: null, directories: [{name: 'a-first', path: 'a-first'}, {name: 'z-last', path: 'z-last'}]});
  assert.equal(directories.resolve(''), realpathSync.native(home));
  const nested = directories.browse(root.directories[0].path);
  assert.equal(nested.parentPath, '');
  assert.deepEqual(nested.directories, [{name: '中文 空格', path: 'a-first/中文 空格'}]);
  const empty = directories.browse(nested.directories[0].path);
  assert.deepEqual(empty, {path: 'a-first/中文 空格', parentPath: 'a-first', directories: []});
  assert.equal(directories.resolve(empty.path), realpathSync.native(join(home, empty.path)));
  assert.deepEqual(directories.browse(empty.parentPath), nested);
});

test('浏览与绑定共用路径边界，拒绝文件、已消失目录及越界路径', t => {
  const {home, outside, directories} = fixture(t);
  const path = directories.browse().directories[1].path;
  rmdirSync(join(home, path));
  for (const method of [directories.browse, directories.resolve]) {
    for (const invalid of [null, ['a-first'], '/tmp', home, outside, 'C:relative', 'C:\\absolute', '\\rooted', '\\\\host\\share', '//host/share', '../home-other', 'a-first/../z-last', 'a-first\\..\\z-last', 'a\0b']) {
      assert.throws(() => method(invalid), {status: 400}, JSON.stringify(invalid));
    }
    for (const missing of [path, 'not-a-directory.txt', 'missing/child']) assert.throws(() => method(missing), {status: 404});
  }
});

test(`拒绝根内与越界${process.platform === 'win32' ? '目录联接' : '符号链接'}`, t => {
  const {home, outside, directories, link} = fixture(t);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  link(join(home, 'a-first'), join(home, 'inside-link'), kind);
  link(outside, join(home, 'outside-link'), kind);
  assert.deepEqual(directories.browse().directories.map(entry => entry.name), ['a-first', 'z-last']);
  for (const method of [directories.browse, directories.resolve]) {
    for (const path of ['inside-link', 'inside-link/中文 空格', 'outside-link']) assert.throws(() => method(path), {status: 400});
  }
});

test('Windows 原生分隔符与路径别名', {skip: process.platform !== 'win32'}, t => {
  const {directories} = fixture(t);
  assert.equal(directories.browse('a-first\\中文 空格').path, 'a-first/中文 空格');
  for (const path of ['C:', 'C:/Users', '\\\\?\\C:\\Users', '\\\\.\\C:\\Users', '\\\\server\\share', 'a-first/.. /z-last', 'a-first./中文 空格', 'a-first:stream']) {
    assert.throws(() => directories.resolve(path), {status: 400});
  }
});

// Run the real Express middleware with an in-memory HTTP transport, without listen().
function request(app: ReturnType<typeof createApp>, url: string, body?: unknown, origin?: string) {
  return new Promise<{status: number; body: unknown; cache?: string}>((resolve, reject) => {
    let raw = '';
    const socket = new Socket();
    socket._write = (chunk, _encoding, done) => { raw += chunk.toString(); done(); };
    socket._writev = (chunks, done) => { for (const {chunk} of chunks) raw += chunk.toString(); done(); };
    const req = new IncomingMessage(socket);
    const res = new ServerResponse(req);
    req.url = url;
    req.httpVersion = '1.1';
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;
    req.method = body === undefined ? 'GET' : 'POST';
    req.headers.host = 'localhost';
    if (origin) req.headers.origin = origin;
    if (body !== undefined) {
      const json = JSON.stringify(body);
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(json));
      req.push(json);
    }
    req.push(null);
    res.assignSocket(socket);
    res.on('error', reject);
    res.on('finish', () => {
      try {
        const json = raw.slice(raw.indexOf('\r\n\r\n') + 4);
        resolve({status: res.statusCode, body: json ? JSON.parse(json) : undefined, cache: res.getHeader('Cache-Control') as string | undefined});
      } catch (error) { reject(error); } finally { socket.destroy(); }
    });
    app(req, res);
  });
}

test('HTTP 列目录、同源拒绝和绑定契约不调用真实 Git', async t => {
  const {home, directories} = fixture(t);
  const bound: string[] = [];
  const records = new Records(':memory:');
  t.after(() => records.db.close());
  const service = new Service(records, async () => { throw new Error('Unexpected model call'); }, path => {
    bound.push(path);
    throw new Error('Fixture is not a Git worktree');
  });
  const app = createApp(service, directories);
  assert.deepEqual((await request(app,'/api/analysis-sessions')).body,[]);
  const browse = '/api/workspaces/directories';
  const post = '/api/workspaces';
  assert.deepEqual(await request(app, browse), {status: 200, body: directories.browse(), cache: 'no-store'});
  const nested = 'a-first/中文 空格';
  assert.deepEqual((await request(app, `${browse}?path=${encodeURIComponent(nested)}`)).body, directories.browse(nested));
  assert.equal((await request(app, `${browse}?path=&path=a-first`)).status, 400);
  assert.equal((await request(app, browse, undefined, 'http://other.invalid')).status, 403);
  assert.equal((await request(app, post, {path: ''}, 'http://other.invalid')).status, 403);
  assert.equal((await request(app, post, {})).status, 400);
  assert.equal((await request(app, post, {path: home})).status, 400);
  assert.equal((await request(app, post, {path: 'missing'})).status, 404);
  assert.deepEqual(bound, []);
  const path = realpathSync(directories.resolve(nested));
  const result = await request(app, post, {path: nested});
  const {workspaceId} = result.body as {workspaceId: string};
  assert.match(workspaceId, /^[\da-f-]{36}$/);
  assert.deepEqual(result, {status: 201, body: {workspaceId, path, gitReady: false}, cache: 'no-store'});
  assert.equal(records.get<{root: string}>('workspace', workspaceId)?.root, path);
  assert.deepEqual(bound, [path]);
  assert.deepEqual((await request(app,`${post}/${workspaceId}`)).body,result.body);
  const second=service.bind(home);
  const start=(ws:string,text:string)=>service.start({workspaceId:ws,kind:'analysis',input:{text}}).runId;
  const a=start(workspaceId,'第一个'), b=start(second.workspaceId,'第二个');
  await Promise.all([service.driving.get(a),service.driving.get(b)]);
  assert.deepEqual((await request(app,'/api/analysis-sessions')).body,[{workspaceId:second.workspaceId,path:home,runs:[{id:b,text:'第二个'}]},{workspaceId,path,runs:[{id:a,text:'第一个'}]}]);
  const run = service.run(a);
  records.put('run', a, {...run, gatewayRetries: {'private-checkpoint': 1}});
  records.put('layout', a, {host:{x:1,y:2}});
  records.put('round-nodes', a, {1:['host']});
  records.put('instance', `${a}/fixture`, {id:`${a}/fixture`, agentId:'host'});
  const runPath = `/api/runs/${a}`;
  const view = await request(app, runPath);
  assert.equal(view.status, 200);
  const runBody = view.body as {runId: string; revision: number; conversation: {request: string}} & Record<string, unknown>;
  assert.equal(runBody.runId, a);
  assert.equal(runBody.conversation.request, '第一个');
  for (const key of ['input', 'graph', 'states', 'gatewayRetries']) assert.equal(key in runBody, false);
  const graph = await request(app, `${runPath}/graph`);
  assert.equal(graph.status, 200);
  const graphBody = graph.body as {revision: number; positions: unknown; rounds: unknown; instances: {id: string}[]};
  assert.equal(graphBody.revision, runBody.revision);
  assert.deepEqual(graphBody.positions, {host:{x:1,y:2}});
  assert.deepEqual(graphBody.rounds, {1:['host']});
  assert.deepEqual(graphBody.instances.find(item => item.id === `${a}/fixture`), {id:`${a}/fixture`, agentId:'host'});
  const logs = await request(app, `${runPath}/logs`);
  assert.equal(logs.status, 200);
  assert.ok(Array.isArray((logs.body as {entries: unknown[]}).entries));
  assert.equal((await request(app, `${runPath}/logs?after=not-a-cursor`)).status, 400);
  assert.equal((await request(app, '/api/runs/unknown/graph')).status, 404);
  await assert.rejects(service.resume(a),{status:409});
  assert.equal((await request(app, `${runPath}/spec`)).status, 404);
  const {specRef} = service.importSpec(workspaceId, '# 项目目标');
  records.put('run', a, {...run, phase: 'published', status: 'completed', specRef});
  assert.deepEqual(await request(app, `${runPath}/spec`), {status: 200, body: {markdown: '# 项目目标'}, cache: 'no-store'});
  service.deleteTask(a);
  assert.equal((await request(app, `${runPath}/spec`)).status, 404);
});
