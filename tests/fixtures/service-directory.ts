import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Service, type Options } from '@weave/core';

export function serviceDirectory(t: TestContext, prefix: string) {
  // Git reports long paths even when Windows TEMP uses an 8.3 alias.
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  const live = new Set<TestService>();
  class TestService extends Service {
    override async close() {
      if (live.delete(this)) await super.close();
    }
  }
  t.after(async () => {
    for (const service of live) await service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  function open(options: Options) {
    const service = new TestService(options);
    live.add(service);
    return service;
  }
  return { root, open };
}
