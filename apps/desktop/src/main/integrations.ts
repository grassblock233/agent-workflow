import { Menu } from 'electron';
import type { NoticeMessage } from '../shared/control';

/** T03 注册受信页面协议时使用的固定来源标识。 */
export const APP_PROTOCOL_SCHEME = 'weave-app';
export const APP_PROTOCOL_HOST = 'app';

/**
 * T03 接入：在受信会话中注册标准、安全、支持流式响应的 weave-app://app/ 协议，
 * 静态资源按随包清单读取，只有 /api/v1/ 路径代理到本次 Host。
 */
export function registerAppProtocol(): boolean {
  return false;
}

/** T06 接入自定义标题栏和菜单；骨架不保留 Electron 默认菜单。 */
export function installApplicationMenu(): void {
  Menu.setApplicationMenu(null);
}

export type TrayController = {
  isAvailable(): boolean;
  destroy(): void;
};

/**
 * T07 接入：仅在 StatusNotifierWatcher 存在且本应用条目已登记时返回托盘控制器；
 * 无托盘宿主、查询超时或识别失败时返回 null，由窗口关闭流程退化为最小化。
 */
export function createTray(): TrayController | null {
  return null;
}

/** T07 接入：Host notice 统一去重并触发系统通知，页面不各自根据 SSE 弹窗。 */
export function notifyNotice(_notice: NoticeMessage): boolean {
  return false;
}
