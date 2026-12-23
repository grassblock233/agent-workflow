import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef, KeyboardEvent, RefObject } from 'react';
import Icon from './Icon';

type Choice = { value: string; label: string; disabled?: boolean; group?: string };

export function useDropdown(
  trigger: RefObject<HTMLElement | null>,
  options: Choice[],
  value: string,
  onChange: (value: string) => void,
  label?: string,
) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string | null>(null);
  const open = active !== null;
  const enabled = options.filter(item => !item.disabled);
  const current = enabled.find(item => item.value === active) ?? enabled.find(item => item.value === value) ?? enabled[0];
  const activeId = open && current ? id + '-' + options.indexOf(current) : undefined;

  useLayoutEffect(() => {
    const list = menu.current;
    const button = trigger.current;
    if (!open || !list || !button) return;
    const position = () => {
      const rect = button.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      list.style.minWidth = Math.min(window.innerWidth - 16, Math.max(148, rect.width)) + 'px';
      list.style.maxHeight = Math.min(360, Math.max(above, below)) + 'px';
      const centered = rect.left + (rect.width - list.offsetWidth) / 2;
      list.style.left = Math.max(8, Math.min(centered, window.innerWidth - list.offsetWidth - 8)) + 'px';
      list.style.top = (below >= above || list.offsetHeight <= below ? rect.bottom + 6 : rect.top - list.offsetHeight - 6) + 'px';
    };
    const observer = new ResizeObserver(position);
    observer.observe(button);
    observer.observe(list);
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open, trigger]);

  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  function choose(item: Choice) {
    if (item.disabled) return;
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
    if (item.value !== value) onChange(item.value);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!open) {
      if (!['ArrowDown', 'ArrowUp', 'Enter', ' ', 'F4'].includes(event.key)) return;
      menu.current?.showPopover();
    } else {
      const position = enabled.indexOf(current);
      switch (event.key) {
        case 'ArrowDown': setActive((enabled[position + 1] ?? current)?.value ?? value); break;
        case 'ArrowUp': setActive((enabled[position - 1] ?? current)?.value ?? value); break;
        case 'Home': setActive(enabled[0]?.value ?? value); break;
        case 'End': setActive(enabled.at(-1)?.value ?? value); break;
        case 'Enter':
        case ' ': if (current) choose(current); break;
        case 'Escape':
        case 'F4': menu.current?.hidePopover(); break;
        case 'Tab': menu.current?.hidePopover(); return;
        default: {
          if (event.key.length !== 1 || event.ctrlKey || event.metaKey) return;
          const match = [...enabled.slice(position + 1), ...enabled.slice(0, position + 1)]
            .find(item => item.label.toLowerCase().startsWith(event.key.toLowerCase()));
          if (match) setActive(match.value);
        }
      }
    }
    event.preventDefault();
    event.stopPropagation();
  }

  const controls = {
    'aria-controls': id,
    'aria-expanded': open,
    'aria-activedescendant': activeId,
    onKeyDown,
  };
  const list = (
    <div
      ref={menu}
      id={id}
      popover="auto"
      role="listbox"
      aria-label={label}
      className="process-filter-menu"
      onBeforeToggle={event => setActive(event.newState === 'open' ? value : null)}
      onMouseDown={event => event.preventDefault()}
      onClick={event => event.preventDefault()}
    >
      {options.map((item, i) => (
        <div key={i} role="presentation">
          {item.group && item.group !== options[i - 1]?.group && (
            <div className="select-group">{item.group}</div>
          )}
          <div
            id={id + '-' + i}
            role="option"
            aria-selected={item.value === value}
            aria-disabled={item.disabled || undefined}
            data-active={item === current}
            onClick={() => choose(item)}
          >
            <span>{item.label}</span>
            {item.value === value && <Icon name="check-lg" size={13} />}
          </div>
        </div>
      ))}
    </div>
  );
  return { controls, list, menu, open };
}

// 保留原生表单值、校验和 label 关联，展开时从浏览器已解析的 option 读取分组与禁用状态。
export default function Select(props: ComponentPropsWithoutRef<'select'>) {
  const trigger = useRef<HTMLSelectElement>(null);
  const wasOpen = useRef(false);
  const [options, setOptions] = useState<Choice[]>([]);
  const { controls, list, menu, open } = useDropdown(
    trigger, options, String(props.value ?? ''), value => {
      const select = trigger.current!;
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    },
  );

  useLayoutEffect(() => {
    const select = trigger.current!;
    if (!open) {
      setOptions(previous => previous.length ? [] : previous);
      return;
    }
    if (select.matches(':disabled') || !select.options.length) {
      menu.current?.hidePopover();
      return;
    }
    setOptions(Array.from(select.options, option => ({
      value: option.value,
      label: option.label,
      disabled: option.matches(':disabled'),
      group: option.parentElement instanceof HTMLOptGroupElement ? option.parentElement.label : undefined,
    })));
  }, [open, props.children, props.disabled, menu]);

  return (
    <>
      <select
        {...props}
        ref={trigger}
        {...controls}
        data-dropdown=""
        onPointerDown={() => {
          // 浏览器可能在 click 之前已将本次点击当作外部点击收起弹层。
          wasOpen.current = open;
        }}
        onMouseDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
        }}
        onClick={event => {
          event.preventDefault();
          if (!open && !(event.detail && wasOpen.current) && event.currentTarget.options.length) menu.current?.showPopover();
          else menu.current?.hidePopover();
          wasOpen.current = false;
        }}
      />
      {list}
    </>
  );
}
