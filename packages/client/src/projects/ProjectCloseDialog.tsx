import { useRef, type RefObject } from 'react';
import Icon from '../primitives/Icon';
import { useModalDialog } from './useModalDialog';

type CloseState =
  | { phase: 'busy'; activeRuns: number; pending: number }
  | { phase: 'failed'; message: string };

type Props = {
  trigger: RefObject<HTMLElement | null>;
  state: CloseState;
  onBack: () => void;
  onContinue: () => void;
  onRetry: () => void;
};

/**
 * 显式关闭工程的占用确认与失败重试弹窗：
 * - 仍被运行占用时说明关闭后任务继续、工程仍由桌面版占用，可返回工程或继续关闭；
 * - 无法确认编辑会话已释放时保留窗口与草稿，可重试关闭或返回工程。
 */
export default function ProjectCloseDialog({ trigger, state, onBack, onContinue, onRetry }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const { onCancel, requestClose } = useModalDialog({
    dialog,
    trigger,
    initialFocus: backButton,
    onClose: onBack,
  });

  const busy = state.phase === 'busy';
  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="proj-close-title"
      aria-describedby="proj-close-description"
      onCancel={onCancel}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="proj-close-title">{busy ? '关闭工程' : '关闭工程失败'}</h2>
          {busy ? (
            <p id="proj-close-description">
              关闭后任务会继续，当前工程仍由桌面版占用。关闭窗口后可从欢迎页的“后台任务”重新进入工程查看进度。
            </p>
          ) : (
            <p id="proj-close-description">
              工程仍未关闭，当前窗口与草稿已保留。可以重试关闭，或返回工程继续编辑。
            </p>
          )}
        </header>
        <div className="proj-dialog-body">
          {busy ? (
            <p className="proj-notice" role="status">
              <Icon name="circle-fill" size={9} /> 仍有 {state.activeRuns} 个运行中的任务
              {state.pending > 0 ? `、${state.pending} 项待处理操作` : ''}；任务不会因关闭窗口而停止。
            </p>
          ) : (
            <p className="proj-alert" role="alert">
              {state.message}
            </p>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <button ref={backButton} type="button" className="proj-btn" onClick={requestClose}>
            返回工程
          </button>
          {busy ? (
            <button
              type="button"
              className="proj-btn danger"
              onClick={() => {
                onContinue();
              }}
            >
              <Icon name="x-lg" size={13} /> 继续关闭
            </button>
          ) : (
            <button
              type="button"
              className="proj-btn primary"
              onClick={() => {
                onRetry();
              }}
            >
              <Icon name="arrow-clockwise" size={13} /> 重试关闭
            </button>
          )}
        </footer>
      </div>
    </dialog>
  );
}
