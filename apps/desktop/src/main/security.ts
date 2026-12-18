import type { Session, WebContents } from 'electron';
import { pathToFileURL } from 'node:url';
import { APP_PROTOCOL_HOST, APP_PROTOCOL_SCHEME } from './app-protocol';

export type NavigationPolicy = {
  allow(url: string): boolean;
};

/**
 * 本地页面与固定应用来源约束。受信页面只能是随包 pages/ 下的 file 页面或
 * weave-app://app/ 的根入口；用户提交的地址、外部 URL 和重定向不自动放行。
 */
export function createNavigationPolicy(pagesDirectory: string): NavigationPolicy {
  const base = pathToFileURL(pagesDirectory.endsWith('/') ? pagesDirectory : pagesDirectory + '/').href;
  return {
    allow(url: string): boolean {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'file:') return parsed.href.startsWith(base);
        return isTrustedAppUrl(parsed);
      } catch {
        return false;
      }
    },
  };
}

function isTrustedAppUrl(parsed: URL): boolean {
  return (
    parsed.protocol === APP_PROTOCOL_SCHEME + ':' &&
    parsed.hostname === APP_PROTOCOL_HOST &&
    parsed.port === '' &&
    parsed.username === '' &&
    parsed.password === '' &&
    (parsed.pathname === '/' || parsed.pathname === '' || parsed.pathname === '/index.html')
  );
}

export function isTrustedAppUrlString(url: string): boolean {
  try {
    return isTrustedAppUrl(new URL(url));
  } catch {
    return false;
  }
}

/**
 * 下载只允许来自受信应用协议或该来源创建的 Blob；外部 URL 与 data URL 不进入下载流程，
 * 也不因此获得外部导航能力。
 */
export function isTrustedDownloadUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === APP_PROTOCOL_SCHEME + ':') {
      return parsed.hostname === APP_PROTOCOL_HOST && !parsed.username && !parsed.password;
    }
    if (parsed.protocol === 'blob:') {
      const inner = new URL(url.slice('blob:'.length));
      return (
        inner.protocol === APP_PROTOCOL_SCHEME + ':' &&
        inner.hostname === APP_PROTOCOL_HOST &&
        !inner.username &&
        !inner.password
      );
    }
    return false;
  } catch {
    return false;
  }
}

export type SessionSecurityOptions = {
  onBlockedDownload?: (scheme: string) => void;
};

export function configureSessionSecurity(target: Session, options: SessionSecurityOptions = {}): void {
  target.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  target.setPermissionCheckHandler(() => false);
  target.setDevicePermissionHandler(() => false);
  target.on('will-download', (event, item) => {
    const url = item.getURL();
    if (isTrustedDownloadUrl(url)) return;
    let scheme = 'unknown';
    try {
      scheme = new URL(url).protocol.replace(/:$/, '') || 'unknown';
    } catch {
      // 无效 URL 使用稳定占位方案名，不记录完整地址。
    }
    event.preventDefault();
    options.onBlockedDownload?.(scheme);
  });
}

/** 拒绝新窗口、内嵌 webview 与非受信任导航。 */
export function hardenWebContents(contents: WebContents, policy: NavigationPolicy): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => {
    if (!policy.allow(url)) event.preventDefault();
  });
  contents.on('will-redirect', (event, url) => {
    if (!policy.allow(url)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}
