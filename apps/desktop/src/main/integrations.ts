import {
  Menu,
  protocol,
  type BrowserWindow,
  type MenuItemConstructorOptions,
  type Protocol,
} from 'electron';
import type { MenuAction } from '../shared/bridge';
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

export type ApplicationMenuActions = {
  /** 把保存/关闭标签等动作发给当前聚焦窗口的渲染页面。 */
  sendMenu?: (action: MenuAction, window?: BrowserWindow) => void;
  /** 打开工程先切到欢迎页并触发其原生目录选择流程。 */
  openProject?: (window?: BrowserWindow) => void;
  /** 退出必须进入统一退出入口，不直接结束进程。 */
  requestQuit?: () => void;
};

/**
 * 自定义标题栏是可见菜单。原生按键加速由 `WindowManager` 的
 * `before-input-event` 统一处理（Ctrl+O/S/W/Q），这里不再注册菜单加速，
 * 避免同一按键经原生菜单与页面再次触发。窗口为无边框且隐藏菜单栏。
 */
export function installApplicationMenu(actions: ApplicationMenuActions = {}): void {
  if (!actions.sendMenu && !actions.openProject && !actions.requestQuit) {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开工程…',
          click: (_item, window) =>
            actions.openProject?.(window as unknown as BrowserWindow | undefined),
        },
        {
          label: '保存',
          click: (_item, window) =>
            actions.sendMenu?.('save', window as unknown as BrowserWindow | undefined),
        },
        {
          label: '关闭标签或窗口',
          click: (_item, window) =>
            actions.sendMenu?.('close-tab', window as unknown as BrowserWindow | undefined),
        },
        { type: 'separator' },
        {
          label: '退出织序',
          click: () => actions.requestQuit?.(),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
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
