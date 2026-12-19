// 缩到最窄后留出缓冲距离，展开和反向拖回共用较短的行程。
const COLLAPSE_DISTANCE = 68;
const PULL_DISTANCE = 44;

export function sidebarSnap(width: number, minWidth: number, collapsed: boolean, anchor: number) {
  const closeAt = minWidth - COLLAPSE_DISTANCE;
  if (collapsed) {
    anchor = Math.min(anchor, width);
    if (width >= anchor + PULL_DISTANCE) return { collapsed: false, anchor: width };
  } else {
    anchor = Math.max(anchor, width);
    if (width <= Math.min(closeAt, anchor - PULL_DISTANCE)) return { collapsed: true, anchor: width };
  }
  return { collapsed, anchor };
}
