import type { Session, WebContents } from 'electron';
import { pathToFileURL } from 'node:url';

export type NavigationPolicy = {
  allow(url: string): boolean;
};

/**
 * 本地页面来源约束。T03 在这里追加受信任的 weave-app://app/ 页面；
 * 用户提交的地址、外部 URL 和重定向不自动放行。
 */
export function createNavigationPolicy(pagesDirectory: string): NavigationPolicy {
  const base = pathToFileURL(pagesDirectory.endsWith('/') ? pagesDirectory : pagesDirectory + '/').href;
  return {
    allow(url: string): boolean {
      try {
        const parsed = new URL(url);
        return parsed.protocol === 'file:' && parsed.href.startsWith(base);
      } catch {
        return false;
      }
    },
  };
}

export function configureSessionSecurity(target: Session): void {
  target.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  target.setPermissionCheckHandler(() => false);
  target.setDevicePermissionHandler(() => false);
}

/** 拒绝新窗口、内嵌 webview 与非受信任导航。 */
export function hardenWebContents(contents: WebContents, policy: NavigationPolicy): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => {
    if (!policy.allow(url)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}
