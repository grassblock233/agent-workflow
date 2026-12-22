import type { MemoryEntry } from '@weave/contracts';
export type { MemoryEntry } from '@weave/contracts';
export type MemoryPoolState = { entries: MemoryEntry[]; chars: number };
export type MemoryReceipt = { pool: string; written: true; entryId: string };
export const emptyPool = (): MemoryPoolState => ({ entries: [], chars: 0 });
// Count Unicode code points without materializing the whole array. Array.from() builds a
// temporary array of every code point just to read its length, which is wasteful on the large
// tool outputs and memory entries this pool trims. for...of visits code points directly.
export const codePoints = (text: string): number => {
  let count = 0;
  for (const _ of text) count++;
  return count;
};

export function appendMemory(
  state: MemoryPoolState,
  entry: MemoryEntry,
  capacity: { maxEntries: number; maxChars: number },
): MemoryPoolState {
  const size = codePoints(entry.text);
  if (size === 0) throw Error('INVALID_ARGUMENTS');
  if (size > capacity.maxChars) throw Error('MEMORY_ENTRY_TOO_LARGE');
  const entries = [...state.entries, entry];
  let chars = state.chars + size;
  let first = 0;
  while (entries.length - first > capacity.maxEntries || chars > capacity.maxChars)
    chars -= codePoints(entries[first++].text);
  return { entries: entries.slice(first), chars };
}
