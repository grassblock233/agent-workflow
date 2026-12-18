import { Menu, protocol, type Protocol } from 'electron';
import type { NoticeMessage } from '../shared/control';
import { APP_PROTOCOL_HOST, APP_PROTOCOL_SCHEME } from './app-protocol';

export { APP_PROTOCOL_HOST, APP_PROTOCOL_SCHEME } from './app-protocol';

/**
 * 固定应用来源必须作为标准、安全、支持 fetch 与流式响应的协议注册；
 * 该调用只能在 app ready 之前执行一次。
 */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ]);
}

/**
 * 在受信持久会话中注册协议处理器。静态资源按随包清单读取，
 * 只有 /api/v1/ 路径交给当前 Host 代理。
 */
export function registerAppProtocol(
  target: Protocol,
  handler: (request: Request) => Promise<Response>,
): void {
  target.handle(APP_PROTOCOL_SCHEME, handler);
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
