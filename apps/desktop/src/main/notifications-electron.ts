import { Notification } from 'electron';
import type { SystemNotifier } from './notifications';

/** Electron 系统通知适配；点击只路由到运行页，不执行任何审批。 */
export function createElectronNotifier(): SystemNotifier {
  return {
    isSupported: () => Notification.isSupported(),
    show({ title, body, onClick }) {
      const notification = new Notification({ title, body });
      notification.on('click', () => onClick());
      notification.show();
      return {
        close: () => {
          try {
            notification.close();
          } catch {
            // 通知已关闭或宿主已退出。
          }
        },
      };
    },
  };
}
