import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { localPath } from './storage.ts';
import { insist, str } from '../runs/types.ts';

// This policy applies only to the built-in downloader, never to native Shell.

export function dependencyURL(raw: unknown, configured = process.env.WEAVE_DEPENDENCY_ORIGINS ?? '') {
  const url = new URL(str(raw));
  const origins = configured.split(',').map(x => x.trim()).filter(Boolean);
  insist(url.protocol === 'https:' && !url.username && !url.password && origins.includes(url.origin), '依赖源未获授权', 403);
  return url.href;
}

export async function download(cwd: string, path: string, url: string, signal: AbortSignal, send: typeof fetch = fetch) {
  const destination = localPath(cwd, path);
  const res = await send(dependencyURL(url), {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)])
  });
  insist(res.ok && res.body, '依赖下载失败');
  const reader = res.body.getReader(),
    buffers: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const {
        value,
        done
      } = await reader.read();
      if (done) break;
      size += value.length;
      insist(size <= 8 * 1024 * 1024, '依赖文件超过 8 MiB');
      buffers.push(value);
    }
  } finally {
    await reader.cancel();
  }
  signal.throwIfAborted();
  const bytes = Buffer.concat(buffers);
  insist(localPath(cwd, path) === destination, '目标已变化', 409);
  writeFileSync(destination, bytes, {
    flag: 'wx',
    mode: 0o600
  });
  return {
    size,
    sha256: createHash('sha256').update(bytes).digest('hex')
  };
}
