import type { RunFocus } from '../run/types';
import type { DesktopMenuAction, DesktopRendererRequest } from './bridge';

/** 主进程菜单/加速键动作或草稿请求；欢迎页或工程外壳按当前上下文处理。 */
export type DesktopChildCommand =
  | { type: 'menu'; action: DesktopMenuAction }
  | { type: 'request'; request: DesktopRendererRequest };

/** 返回 true 表示已处理（包括已回复草稿请求）；未处理时由应用外壳兜底。 */
export type DesktopCommandHandler = (command: DesktopChildCommand) => boolean | Promise<boolean>;

export type DesktopRegisterCommands = (handler: DesktopCommandHandler) => () => void;

/** 主进程通知点击或聚焦运行/待办后，工程外壳需要应用的运行焦点。 */
export type DesktopFocusRequest = {
  runId: string;
  focus: RunFocus;
  at: number;
};
