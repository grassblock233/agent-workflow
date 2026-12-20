import { emptyRepository } from '../fixtures/git';
import { config } from 'dotenv';
import { Service, defaultGrants } from '@weave/core';
import { createClient } from '@weave/llm-api';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

if (process.env.WEAVE_LIVE_ANALYSIS !== '1') throw Error('多轮真实调用需显式设置 WEAVE_LIVE_ANALYSIS=1');
config({ quiet: true });
const root = mkdtempSync(join(tmpdir(), 'weave-live-')),
  dir = join(root, 'notes');
mkdirSync(dir);
emptyRepository(dir);
const env = process.env;
let count = 0,
  total = 0;
const checks = () => {
  if (count >= 30 || total >= 120000) throw Error('LIVE_LIMIT');
  count++;
};
const service = new Service({
  templates: resolve('templates'),
  filename: join(root, 'test.db'),
  defaults: {
    provider: {
      name: 'DeepSeek',
      vendor: 'deepseek',
      protocol: 'chat',
      baseURL: 'https://api.deepseek.com',
    },
    model: {
      name: '示例',
      id: env.DEEPSEEK_MODEL || 'deepseek-flash',
      providerId: 'default',
      window: 128000,
      maxOutput: 1536,
    },
    key: env.DEEPSEEK_API_KEY,
  },
  client: (m) => {
    const c = createClient(m, { apiKey: env.DEEPSEEK_API_KEY, retries: 0, totalMs: 60000 });
    function limited(run: typeof c.stream): typeof c.stream {
      return async (req) => {
        checks();
        const r = await run(req);
        total += (r.usage?.input || 0) + (r.usage?.output || 0);
        console.log(
          count,
          total,
          r.status,
          'code' in r ? r.code : r.blocks.filter((b) => b.type === 'tool-call').map((b) => b.name),
        );
        return r;
      };
    }
    return { ...c, stream: limited(c.stream), complete: limited(c.complete) };
  },
});
try {
  const w = service.library.publish('workspaces', {
    name: 'Weave',
    path: dir,
    grants: {
      ...defaultGrants,
      shell: 'deny',
      read_file: 'deny',
      write_file: 'deny',
      apply_patch: 'deny',
      glob: 'deny',
      grep: 'deny',
    },
  });
  const graph=structuredClone(service.library.current('workflows','requirement-analysis').value.graph);
  graph.nodes[0].config.value='保存笔记标题时用 String.trim() 去掉两侧空白，结果为空则拒绝保存并提示标题不能为空。仅设一个议题，邀请产品与测试各发言一次。';
  const flow=service.library.publish('workflows',{name:'标题处理',graph});
  const id = (await service.start({workspaceId:w.id,workflowId:flow.id})).id;
  await service.idle();
  const v = service.snapshot(id);
  console.log(
    new Date().toISOString(),
    v.status,
    v.reason?.match(/^[A-Z_]+/)?.[0],
    v.interactions.map((i) => i.kind),
  );
  assert.equal(v.status, 'completed');
  for(const key of ['requirement','design'])assert.ok(String(v.output?.[key]??'').trim());
} finally {
  await service.close();
  rmSync(root, { recursive: true, force: true });
}
