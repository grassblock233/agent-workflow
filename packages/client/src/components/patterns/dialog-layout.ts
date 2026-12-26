/**
 * 小尺寸表单弹窗的布局类：桌面固定 460px，窄屏两侧至少留 1rem。
 * 只包含布局（宽度、间距、滚动与页脚分区），颜色、字号与圆角仍由 Dialog 组件决定。
 */
export const smallDialogContentClass =
  'flex max-h-[min(84dvh,720px)] w-[min(460px,calc(100%-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[460px]';

/** DialogHeader：右上角预留内置关闭按钮的位置。 */
export const dialogHeaderClass = 'flex-none gap-1.5 px-7 pt-4.5 pb-3 pr-12';

/** AlertDialogHeader：AlertDialog 没有内置关闭按钮，左对齐标题与说明。 */
export const alertDialogHeaderClass =
  'flex flex-none flex-col items-start gap-1.5 px-7 pt-4.5 pb-3 text-left';

/** 弹窗正文滚动区。 */
export const dialogBodyClass =
  'flex min-h-0 flex-1 flex-col gap-3.5 overflow-auto px-7 pt-1 pb-4';

/** 弹窗页脚：左侧状态文字 + 右侧取消/主操作。 */
export const dialogFooterClass =
  'mx-0 mb-0 flex-none flex-row flex-wrap items-center justify-end gap-2 rounded-b-xl border-t bg-card px-7 py-3 sm:justify-end';

/** 页脚左侧状态文字，承载 `role="status"` 的进行中文案。 */
export const dialogStatusClass = 'mr-auto flex-1 basis-32 text-xs text-muted-foreground';
