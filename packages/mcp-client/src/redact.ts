const REDACTED = '[redacted]';

/** Build a text redactor for the resolved transport values and explicit extra secrets. */
export function createRedactor(secrets: readonly string[]): (text: string) => string {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret === '') continue;
    variants.add(secret);
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) variants.add(encoded);
    } catch {
      // A lone surrogate cannot be URL-encoded; the raw value is still redacted.
    }
  }
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  if (ordered.length === 0) return (text) => text;
  return (text) => {
    let result = text;
    for (const secret of ordered) {
      if (result.includes(secret)) result = result.replaceAll(secret, REDACTED);
    }
    return result;
  };
}

export function redactJsonValue(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(item => redactJsonValue(item, redact));
  if (value !== null && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[redact(key)] = redactJsonValue(item, redact);
    }
    return output;
  }
  return value;
}

export function redactText(text: string, redact: (text: string) => string): string {
  return redact(text);
}
