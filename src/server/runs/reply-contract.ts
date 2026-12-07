import { Fault } from './types.ts';

export class ReplyFieldError extends Fault {
  constructor(readonly path: string, readonly constraint: string, readonly actual: unknown, readonly agendaOverflow = false) {
    super(422, `${path}：${constraint}`);
  }
}

export type ReplyParser<T> = (raw: Record<string, unknown>) => T;

export function field(ok: unknown, path: string, constraint: string, actual: unknown): asserts ok {
  if (!ok) throw new ReplyFieldError(path, constraint, actual);
}

export function text(value: unknown, path: string) {
  field(typeof value === 'string' && value.trim(), path, '需要非空文本', value);
  return (value as string).trim();
}

export function bool(value: unknown, path: string) {
  field(typeof value === 'boolean', path, '需要布尔值', value);
  return value;
}

export function array<T>(value: unknown, path: string, parse: (item: unknown, path: string) => T) {
  field(Array.isArray(value), path, '需要数组', value);
  return value.map((item, i) => parse(item, `${path}[${i}]`));
}

export function object(value: unknown, path: string): Record<string, unknown> {
  field(value && typeof value === 'object' && !Array.isArray(value), path, '需要对象', value);
  return value as Record<string, unknown>;
}
