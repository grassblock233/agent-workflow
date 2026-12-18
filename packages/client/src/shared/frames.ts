import type { PublicFrame } from '@weave/contracts';

export function layerPath(f: PublicFrame, id: string): string[] | undefined {
  if (f.id === id) return [];
  for (const s of [...f.slots, ...f.history]) {
    for (const child of [...(s.child ? [s.child] : []), ...(s.past ?? [])]) {
      const rest = layerPath(child, id);
      if (rest) return [s.node, ...rest];
    }
  }
}
export function all(f: PublicFrame): PublicFrame[] {
  return [
    f,
    ...[...f.slots, ...f.history].flatMap((s) => [
      ...(s.child ? all(s.child) : []),
      ...(s.past?.flatMap(all) ?? []),
    ]),
  ];
}
