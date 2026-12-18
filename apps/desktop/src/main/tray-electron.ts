import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from 'electron';
import {
  createTrayController,
  type TrayController,
  type TrayControllerOptions,
  type TrayMenuItem,
  type TrayPort,
  type TrayWindowAccessor,
} from './tray';

function menuTemplate(items: TrayMenuItem[]): MenuItemConstructorOptions[] {
  return items.map((item): MenuItemConstructorOptions => {
    if (item.type === 'separator') return { type: 'separator' };
    return {
      label: item.label ?? '',
      enabled: item.enabled !== false,
      ...(item.click ? { click: () => item.click!() } : {}),
      ...(item.submenu ? { submenu: menuTemplate(item.submenu) } : {}),
    };
  });
}

/**
 * 把纯托盘控制器适配到 Electron 的 Tray/Menu。是否可用仍由 StatusNotifier 探测决定，
 * 这里只负责创建对象与渲染菜单；图标为空或创建失败时返回 null，由控制器退化为最小化。
 */
export function createElectronTray(iconPath: string): TrayPort | null {
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) return null;
  const tray = new Tray(image);
  const clickListeners: (() => void)[] = [];
  const doubleClickListeners: (() => void)[] = [];
  tray.on('click', () => {
    for (const listener of [...clickListeners]) listener();
  });
  tray.on('double-click', () => {
    for (const listener of [...doubleClickListeners]) listener();
  });
  return {
    setToolTip(text) {
      tray.setToolTip(text);
    },
    setMenu(items) {
      tray.setContextMenu(Menu.buildFromTemplate(menuTemplate(items)));
    },
    onClick(listener) {
      clickListeners.push(listener);
    },
    onDoubleClick(listener) {
      doubleClickListeners.push(listener);
    },
    destroy() {
      tray.destroy();
    },
  };
}

export type DesktopTrayOptions = {
  iconPath: string;
  windows: TrayWindowAccessor;
  requestQuit: () => void;
  appName?: string;
  log?: TrayControllerOptions['log'];
};

/** 主进程入口：按当前平台/进程探测托盘，保留统一退出入口。 */
export function createDesktopTray(options: DesktopTrayOptions): TrayController {
  return createTrayController({
    createTray: () => createElectronTray(options.iconPath),
    windows: options.windows,
    requestQuit: options.requestQuit,
    ...(options.appName ? { appName: options.appName } : {}),
    ...(options.log ? { log: options.log } : {}),
  });
}
