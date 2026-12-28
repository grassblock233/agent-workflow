import { useRef, useState } from 'react';

type Option = { label: string; recommended?: boolean };
const limit = 6;

export function isQuestionOption(value: unknown): value is Option {
  return typeof value === 'object' && value !== null && 'label' in value && typeof value.label === 'string';
}

export function QuestionOptions({
  options,
  single,
  change,
}: {
  options: Option[];
  single: boolean;
  change: (options: Option[]) => void;
}) {
  const [adding, setAdding] = useState(false);
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const empty = options.findIndex((option) => !option.label.trim());
  const draft = !options.length || (adding && options.length < limit);
  const rows = draft ? [...options, { label: '' }] : options;

  function add() {
    if (empty >= 0) inputs.current[empty]?.focus();
    else if (draft) inputs.current[options.length]?.focus();
    else if (options.length < limit) setAdding(true);
  }

  return (
    <div className="question-options" role="group" aria-label="选项">
      <div className="row">
        选项
        <small>
          {options.length} / {limit}
        </small>
      </div>
      {rows.map((option, index) => {
        const pending = index === options.length;
        const name = `选项 ${index + 1}`;
        return (
          <div className="question-option" key={index}>
            <input
              ref={(element) => {
                inputs.current[index] = element;
              }}
              autoFocus={pending && adding}
              aria-label={name}
              aria-invalid={!pending && !option.label.trim()}
              placeholder={name}
              value={option.label}
              onChange={(event) => {
                const next = [...options];
                next[index] = { ...option, label: event.target.value };
                if (pending) setAdding(false);
                change(next);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                if (index + 1 < rows.length) inputs.current[index + 1]?.focus();
                else add();
              }}
            />
            <label className="choice">
              <input
                type="checkbox"
                aria-label={`推荐${name}`}
                disabled={pending}
                checked={!!option.recommended}
                onChange={(event) => {
                  const checked = event.target.checked;
                  change(
                    options.map((item, i) => {
                      if (i === index) return { ...item, recommended: checked };
                      return single && checked && item.recommended ? { ...item, recommended: false } : item;
                    }),
                  );
                }}
              />
              推荐
            </label>
            <button
              type="button"
              aria-label={`删除${name}`}
              title="删除选项"
              disabled={!options.length}
              onClick={() => {
                if (pending) setAdding(false);
                else change(options.filter((_, i) => i !== index));
                inputs.current[Math.max(0, index - 1)]?.focus();
              }}
            >
              ×
            </button>
          </div>
        );
      })}
      {empty >= 0 && <small role="alert">请填写选项 {empty + 1} 或删除该行</small>}
      {options.length < limit && (
        <button type="button" onClick={add}>
          ＋ 添加选项
        </button>
      )}
    </div>
  );
}
