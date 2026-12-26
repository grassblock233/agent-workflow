/**
 * 首屏外观启动脚本：在组件渲染与首帧绘制前写入根元素状态，避免主题闪烁。
 * 纯解析规则来自 `@/lib/appearance`，与运行时模块共用同一份实现。
 */
import {
  ACCENT_KEY,
  APPEARANCE_KEY,
  applyAppearance,
  resolveAppearance,
} from '@/lib/appearance';

type DesktopInitialAppearance = {
  theme?: unknown;
  themeSource?: unknown;
  accent?: unknown;
};

type AppearanceWindow = Window & {
  weave?: { initialAppearance?: DesktopInitialAppearance };
};

const view = window as AppearanceWindow;
const desktop = view.weave?.initialAppearance;
let mode: unknown;
let accent: unknown;
let systemDark: boolean;

if (desktop) {
  mode = desktop.themeSource;
  accent = desktop.accent;
  systemDark = desktop.theme === 'dark';
} else {
  try {
    mode = localStorage.getItem(APPEARANCE_KEY);
    accent = localStorage.getItem(ACCENT_KEY);
  } catch {
    // 禁用本地存储时仍可跟随系统。
  }
  try {
    systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    systemDark = false;
  }
}

applyAppearance(document.documentElement, resolveAppearance({ mode, accent, systemDark }));
