import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '@weave/server/factory';
import { HostProxy } from '../src/main/host-proxy';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMPLATES = resolve(REPO_ROOT, 'templates');

test('真实 Host：代理完成 session、CSRF 写入与 SSE ready 事件', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weave desktop proxy host '));
  // Windows keeps the SQLite files locked until the host closes.
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  const credential = randomBytes(32).toString('hex');
  const proxy = new HostProxy({ generation: 'real-1', credential, timeoutMs: 3000 });
  t.after(async () => {
    proxy.dispose();
    await server?.close();
    rmSync(root, { recursive: true, force: true });
  });
  server = await startServer({
    templates: TEMPLATES,
    database: join(root, 'workflows.sqlite'),
    stateDir: join(root, 'state'),
    listen: { host: '127.0.0.1', port: 0 },
    auth: 'bridge',
    credential,
  });
  proxy.attach(server.address);
  await proxy.verify();

  const session = await proxy.handle(new Request('weave-app://app/api/v1/session'));
  assert.equal(session.status, 200);
  const { csrf } = (await session.json()) as { csrf: string };
  assert.match(csrf, /^[0-9a-f]{64}$/);
  assert.equal(session.headers.get('set-cookie'), null);

  const workflows = await proxy.handle(new Request('weave-app://app/api/v1/workflows'));
  assert.equal(workflows.status, 200);
  const rows = (await workflows.json()) as { id: string }[];
  assert.ok(rows.some((row) => row.id === 'requirement-analysis'));

  const projectDir = join(root, 'project');
  mkdirSync(projectDir);
  const created = await proxy.handle(
    new Request('weave-app://app/api/v1/projects', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Weave-CSRF': csrf,
        'Idempotency-Key': 'create-project-1',
      },
      body: JSON.stringify({ name: '代理工程', path: projectDir, templateId: 'blank' }),
    }),
  );
  assert.equal(created.status, 200);
  const project = (await created.json()) as { id: string; path: string };
  assert.equal(project.path, projectDir);

  const fetched = await proxy.handle(
    new Request('weave-app://app/api/v1/projects/' + encodeURIComponent(project.id)),
  );
  assert.equal(fetched.status, 200);
  assert.equal(((await fetched.json()) as { id: string }).id, project.id);

  const stream = await proxy.handle(
    new Request(
      'weave-app://app/api/v1/projects/' + encodeURIComponent(project.id) + '/capability-events',
    ),
  );
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + 3000;
  while (!text.includes('event: ready') && Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.match(text, /event: ready/);
  await reader.cancel();

  const noCsrf = await proxy.handle(
    new Request('weave-app://app/api/v1/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),
  );
  assert.equal(noCsrf.status, 403);
  assert.equal(((await noCsrf.json()) as { code: string }).code, 'SESSION_REQUIRED');
});
