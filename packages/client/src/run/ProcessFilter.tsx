import { useId, useLayoutEffect, useRef, useState } from 'react';
import Icon from '../primitives/Icon';

type Choice = { value: string; label: string };

export default function ProcessFilter({ label, caption, value, options, onChange }: {
  label: string;
  caption?: string;
  value: string;
  options: Choice[];
  onChange: (value: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string | null>(null);
  const open = active !== null;
  const selected = options.find(item => item.value === value) ?? options[0];
  const index = Math.max(0, options.findIndex(item => item.value === active));

  useLayoutEffect(() => {
    const list = menu.current;
    const button = trigger.current;
    if (!open || !list || !button) return;
    const position = () => {
      const rect = button.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      list.style.minWidth = Math.max(148, rect.width) + 'px';
      list.style.maxHeight = Math.min(360, Math.max(above, below)) + 'px';
      list.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - list.offsetWidth - 8)) + 'px';
      list.style.top = (list.offsetHeight <= below ? rect.bottom + 6 : rect.top - list.offsetHeight - 6) + 'px';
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
  }, [open]);

  useLayoutEffect(() => {
    if (open) menu.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }, [open, index]);

  function choose(item: Choice) {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
    if (item.value !== value) onChange(item.value);
  }

  return (
    <div className="process-filter">
      {caption && <span>{caption}</span>}
      <button
        ref={trigger}
        type="button"
        className="process-filter-trigger"
        role="combobox"
        aria-label={label}
        aria-controls={id}
        aria-expanded={open}
        aria-activedescendant={open ? id + '-' + index : undefined}
        popoverTarget={id}
        title={selected.label}
        onKeyDown={event => {
          if (!open) {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            menu.current?.showPopover();
          } else {
            switch (event.key) {
              case 'ArrowDown': setActive(options[Math.min(index + 1, options.length - 1)].value); break;
              case 'ArrowUp': setActive(options[Math.max(index - 1, 0)].value); break;
              case 'Home': setActive(options[0].value); break;
              case 'End': setActive(options[options.length - 1].value); break;
              case 'Enter':
              case ' ': choose(options[index]); break;
              case 'Escape': menu.current?.hidePopover(); break;
              case 'Tab': menu.current?.hidePopover(); return;
              default: return;
            }
          }
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <span>{selected.label}</span>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={11} />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="listbox"
        aria-label={label}
        className="process-filter-menu"
        onToggle={event => setActive(event.currentTarget.matches(':popover-open') ? selected.value : null)}
      >
        {options.map((item, i) => (
          <div
            key={item.value}
            id={id + '-' + i}
            role="option"
            aria-selected={item.value === value}
            data-active={i === index}
            onMouseDown={event => event.preventDefault()}
            onClick={() => choose(item)}
          >
            {item.label}
            {item.value === value && <Icon name="check-lg" size={13} />}
          </div>
        ))}
      </div>
    </div>
  );
}
