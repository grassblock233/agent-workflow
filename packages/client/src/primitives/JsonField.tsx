import { useEffect, useRef, useState } from 'react';
import { toText } from '../api/index';

export function JsonField({
  label,
  value,
  change,
}: {
  label: string;
  value: unknown;
  change: (value: any) => void;
}) {
  const [text, setText] = useState(toText(value)),
    [error, setError] = useState('');
  const current = useRef(toText(value));
  useEffect(() => {
    const next = toText(value);
    if (next !== current.current) {
      current.current = next;
      setText(next);
      setError('');
    }
  }, [value]);
  return (
    <label>
      {label}
      <textarea
        rows={Math.min(15, Math.max(3, text?.split('\n').length ?? 3))}
        spellCheck={false}
        className="code-field"
        value={text ?? ''}
        onChange={(e) => {
          setText(e.target.value);
          try {
            const data = JSON.parse(e.target.value);
            change(data);
            current.current = toText(data);
            setError('');
          } catch (failure) {
            const reason = failure instanceof Error && !(failure instanceof SyntaxError) && failure.message
              ? failure.message
              : 'JSON 格式错误。';
            setError(reason + '已保留上次有效值。');
          }
        }}
      />
      {error && <small role="alert">{error}</small>}
    </label>
  );
}
