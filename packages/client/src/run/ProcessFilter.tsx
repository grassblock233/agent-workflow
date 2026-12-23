import { useRef } from 'react';
import Icon from '../primitives/Icon';
import { useDropdown } from '../primitives/Select';

type Choice = { value: string; label: string };

export default function ProcessFilter({ label, centered, caption, value, options, onChange }: {
  label: string;
  centered?: boolean;
  caption?: string;
  value: string;
  options: Choice[];
  onChange: (value: string) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const { controls, list, open } = useDropdown(trigger, options, value, onChange, label);
  const selected = options.find(item => item.value === value) ?? options[0];

  return (
    <div className="process-filter" data-centered={centered}>
      {caption && <span>{caption}</span>}
      <button
        ref={trigger}
        type="button"
        className="process-filter-trigger"
        role="combobox"
        aria-label={label}
        {...controls}
        popoverTarget={controls['aria-controls']}
        title={selected.label}
      >
        <span>{selected.label}</span>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={11} />
      </button>
      {list}
    </div>
  );
}
