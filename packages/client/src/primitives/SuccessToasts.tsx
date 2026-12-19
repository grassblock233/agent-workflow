import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode,
} from 'react';
import Icon from './Icon';

const SuccessContext = createContext<(text: string) => void>(() => {});
const duration = 4000;
type Toast = { id: number; text: string };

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
      {children}
      {items.length > 0 && (
        <div className="success-toasts" ref={layer} popover="manual">
          {items.map((item) => (
            <SuccessToast key={item.id} item={item} remove={remove} />
          ))}
        </div>
      )}
    </SuccessContext.Provider>
  );
}

function SuccessToast({ item, remove }: { item: Toast; remove: (id: number) => void }) {
  useEffect(() => {
    const timer = window.setTimeout(() => remove(item.id), duration);
    return () => window.clearTimeout(timer);
  }, [item.id, remove]);

  return (
    <div className="success-toast" role="status" style={{ animationDuration: duration + 'ms' }}>
      <Icon name="check-lg" size={16} />
      {item.text}
    </div>
  );
}
