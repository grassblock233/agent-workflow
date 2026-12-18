import { createHash } from 'node:crypto';

/** Hex SHA-256 of a UTF-8 string or bytes. */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Content digest in the `sha256:<hex>` form used by skill and MCP manifests. */
export function contentDigest(value: string | Uint8Array): string {
  return `sha256:${sha256Hex(value)}`;
}

export type BundleDigestEntry = { path: string; bytes: number; digest: string };

/**
 * Deterministic bundle digest: sort entries by UTF-8 path bytes, encode
 * `path\0bytes\0digest\n`, then SHA-256 the concatenated UTF-8 bytes.
 */
export function bundleDigest(entries: readonly BundleDigestEntry[]): string {
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  const hash = createHash('sha256');
  for (const entry of sorted) {
    hash.update(`${entry.path}\0${entry.bytes}\0${entry.digest}\n`, 'utf8');
  }
  return `sha256:${hash.digest('hex')}`;
}
