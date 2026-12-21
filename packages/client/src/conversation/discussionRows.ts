import type { PublicSpeaker, Trace, Values } from '@weave/contracts';

export type Fragment = {
  requestId: string;
  text: string;
  reasoning?: string;
  summary?: string;
  nodeInvocationId?: string;
  instance?: string;
  role?: string;
  publicSpeaker?: PublicSpeaker;
};
export type Live = Record<string, Fragment>;
export function appendFragment(old: Live, invocation: string, part: Fragment): Live {
  const previous = old[invocation];
  const prior = previous?.requestId === part.requestId ? previous : undefined;
  const sameAudience = !!prior?.publicSpeaker === !!part.publicSpeaker;
  const text = ((sameAudience && prior?.text) || '') + part.text;
  const combined = { ...prior, ...part, text: text.slice(-4096) };
  if (part.text && !part.publicSpeaker) delete combined.publicSpeaker;
  if (!part.text && prior) combined.text = prior.text;
  for (const field of ['reasoning', 'summary'] as const) {
    if (part[field]) combined[field] = ((prior?.[field] ?? '') + part[field]).slice(-4096);
  }
  const recent = Object.entries(old)
    .filter(([id]) => id !== invocation)
    .slice(-15);
  return { ...Object.fromEntries(recent), [invocation]: combined };
}

// Keep high-frequency text updates local to the reader, outside the canvas render tree.
export function createFragmentStore() {
  let current: Live = {};
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(batch: readonly [string, Fragment][]) {
      current = batch.reduce((live, [key, part]) => appendFragment(live, key, part), current);
      for (const listener of listeners) listener();
    },
    clear() {
      current = {};
      for (const listener of listeners) listener();
    },
  };
}

export type FragmentStore = ReturnType<typeof createFragmentStore>;

export function discussionGroups(entries: Trace[]) {
  const groups = new Map<string, { title: string; rows: Trace[] }>();
  const current = new Map<string, string>();
  for (const row of entries) {
    const d = row.detail as Values;
    const source = row.nodeInvocationId;
    const discussion = source + '/' + String(d.discussion);
    // Hosts can create multiple topics before selecting the first speaker.
    const key =
      d.topic != null
        ? discussion + '/' + String(d.topic)
        : (current.get(d.discussion ? discussion : source) ?? discussion);
    const group = groups.get(key) ?? { title: '讨论与审查', rows: [] };
    if (row.type === 'discussion.topic') group.title = String(d.text);
    group.rows.push(row);
    groups.set(key, group);
    current.set(discussion, key);
    current.set(source, key);
  }
  return [...groups.values()];
}
