type Side = 'left' | 'right';

/** Register all endpoints before reading offsets, so each group stays centered. */
export function edgeRouting<Key>() {
  const ports = new Map<Key, Map<string, { order: number }[]>>();
  const widths = { left: 0, right: 0 };
  function port(key: Key, side: Side | 'top' | 'bottom', order: number, span = Infinity) {
    if (!ports.has(key)) ports.set(key, new Map());
    const sides = ports.get(key)!;
    if (!sides.has(side)) sides.set(side, []);
    const group = sides.get(side)!;
    const item = { order };
    const next = group.findIndex(other => other.order > order);
    if (next < 0) group.push(item);
    else group.splice(next, 0, item);
    return () => {
      const step = Math.min(14, span / Math.max(1, group.length - 1));
      return (group.indexOf(item) - (group.length - 1) / 2) * step;
    };
  }
  function lane(side: Side, space = 24) {
    const center = widths[side] + space / 2;
    widths[side] += space;
    return center;
  }
  return { port, lane, widths, ports };
}
