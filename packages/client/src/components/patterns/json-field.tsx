import { useEffect, useRef, useState } from 'react';
import { Textarea } from '@/components/ui/textarea';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';

const toText = (value: unknown) =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2);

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
  const id = 'json-field-' + label.replace(/\s+/g, '-');
  useEffect(() => {
    const next = toText(value);
    if (next !== current.current) {
      current.current = next;
      setText(next);
      setError('');
    }
  }, [value]);
  return (
    <Field data-invalid={!!error || undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Textarea
        id={id}
        rows={Math.min(15, Math.max(3, text?.split('\n').length ?? 3))}
        spellCheck={false}
        className="font-mono text-xs"
        value={text ?? ''}
        aria-invalid={!!error || undefined}
        onChange={(e) => {
          setText(e.target.value);
          try {
            const data = JSON.parse(e.target.value);
            current.current = toText(data);
            change(data);
            setError('');
          } catch {
            setError('JSON 格式错误，已保留上次有效值。');
          }
        }}
      />
      {error && <FieldError>{error}</FieldError>}
    </Field>
  );
}
