import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode,
} from 'react';
import Icon from './Icon';

const SuccessContext = createContext<(text: string) => void>(() => {});
const duration = 4000;
type Toast = { id: number; text: string; error?: boolean; locate?: () => void };
type ReportError = (text: string, locate?: () => void) => () => void;
const ErrorContext = createContext<ReportError>(() => () => {});

export function useErrorToast() {
  return useContext(ErrorContext);
}

export function useSuccessToast() {
  return useContext(SuccessContext);
}

export function SuccessToasts({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const sequence = useRef(0);
  const layer = useRef<HTMLDivElement>(null);
  const notify = useCallback((text: string) => {
    const id = ++sequence.current;
    setItems((current) => [...current, { id, text }]);
  }, []);
  const remove = useCallback((id: number) => {
    setItems((current) => current.filter((item) => item.id !== id));
  }, []);
  const report = useCallback<ReportError>((text, locate) => {
    const id = ++sequence.current;
    setItems((current) => [...current.filter((item) => !item.error), { id, text, error: true, locate }]);
    return () => remove(id);
  }, [remove]);

  // 新提示需要显示在最近打开的原生模态框上方。
  const latest = items.at(-1)?.id;
  useLayoutEffect(() => {
    const element = layer.current;
    if (!element || !latest || !element.showPopover) return;
    if (element.matches(':popover-open')) element.hidePopover();
    element.showPopover();
  }, [latest]);

  return (
    <SuccessContext.Provider value={notify}>
      <ErrorContext.Provider value={report}>{children}</ErrorContext.Provider>
      {items.length > 0 && (
        <div className="success-toasts" ref={layer} popover="manual">
          {items.map((item) => (
            <ToastItem key={item.id} item={item} remove={remove} />
          ))}
        </div>
      )}
    </SuccessContext.Provider>
  );
}

function ToastItem({ item, remove }: { item: Toast; remove: (id: number) => void }) {
  const lifetime = item.error ? 8000 : duration;
  useEffect(() => {
    const timer = window.setTimeout(() => remove(item.id), lifetime);
    return () => window.clearTimeout(timer);
  }, [item.id, lifetime, remove]);

  return (
    <div className="success-toast" role={item.error ? 'alert' : 'status'} style={{ animationDuration: lifetime + 'ms' }}>
      <Icon name={item.error ? 'exclamation-triangle' : 'check-lg'} size={16} />
      {item.error ? <span>{item.text}</span> : item.text}
      {item.locate && (
        <button type="button" onClick={() => { item.locate?.(); remove(item.id); }}>定位问题</button>
      )}
      {item.error && (
        <button type="button" aria-label="关闭错误提示" onClick={() => remove(item.id)}>
          <Icon name="x-lg" size={13} />
        </button>
      )}
    </div>
  );
}
