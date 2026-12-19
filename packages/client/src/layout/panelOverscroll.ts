/** 面板拖过最小宽度后，继续拖动时的阻尼与收起判定。 */
export const OVERDRAG_COLLAPSE_DISTANCE = 48;
export const OVERDRAG_INSET_LIMIT = 48;
export const OVERDRAG_DAMPING_SCALE = 48;

export interface PanelOverscrollPreview {
  /** 当前应显示的宽度；越界时按阻尼衰减，不会一直跟随指针。 */
  width: number;
  /** 指针越过最小宽度的距离。 */
  overdrag: number;
  /** 在当前拖动位置松开是否收起面板。 */
  collapseReady: boolean;
}

export function previewPanelOverscroll(
  requestedWidth: number,
  minWidth: number,
  collapseDistance = OVERDRAG_COLLAPSE_DISTANCE,
): PanelOverscrollPreview {
  if (requestedWidth >= minWidth) {
    return { width: requestedWidth, overdrag: 0, collapseReady: false };
  }
  const overdrag = minWidth - requestedWidth;
  const width = Math.max(
    0,
    minWidth - OVERDRAG_INSET_LIMIT * (1 - Math.exp(-overdrag / OVERDRAG_DAMPING_SCALE)),
  );
  return {
    width,
    overdrag,
    collapseReady: overdrag >= collapseDistance,
  };
}
