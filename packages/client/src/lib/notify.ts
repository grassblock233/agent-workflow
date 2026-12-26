import { toast } from '@/components/ui/toast';

/** 成功提示各自计时，普通提醒沿用 4 秒后自动消失。 */
export const SUCCESS_TOAST_TIMEOUT = 4000;
/** 错误与提醒需要更多阅读时间，并替换上一条错误提示。 */
export const ERROR_TOAST_TIMEOUT = 8000;

const ERROR_TOAST_ID = 'weave-error';
let errorSequence = 0;
let activeErrorToken = 0;

export function notifySuccess(text: string): void {
  toast.add({
    type: 'success',
    title: text,
    timeout: SUCCESS_TOAST_TIMEOUT,
    priority: 'low',
  });
}

/**
 * 显示可关闭的错误/提醒提示。同一 ID 原地替换上一条错误提示；`locate` 存在时
 * 提供“定位问题”动作。返回值只撤销本次登记的那条提示。
 */
export function notifyError(text: string, locate?: () => void): () => void {
  const token = ++errorSequence;
  activeErrorToken = token;
  const dismiss = () => {
    if (activeErrorToken !== token) return;
    activeErrorToken = 0;
    toast.close(ERROR_TOAST_ID);
  };
  toast.add({
    id: ERROR_TOAST_ID,
    type: 'error',
    title: text,
    timeout: ERROR_TOAST_TIMEOUT,
    priority: 'high',
    actionProps: locate
      ? {
          children: '定位问题',
          onClick: () => {
            locate();
            dismiss();
          },
        }
      : undefined,
    onRemove: () => {
      if (activeErrorToken === token) activeErrorToken = 0;
    },
  });
  return dismiss;
}
