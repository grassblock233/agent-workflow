import { basePrompt } from './base';

export type PromptSection = {
  id: string;
  order: number;
  source: 'base' | 'role' | 'capability' | 'delivery';
  text: string;
};
export type Guidance = {
  id: string;
  order: number;
  render: (available: ReadonlySet<string>) => string;
};
export type PromptAssembly = { sections: PromptSection[]; system: string };

export function assemblePrompt(
  role: string,
  available: ReadonlySet<string>,
  guidance: readonly Guidance[],
  delivery = '',
): PromptAssembly {
  const sections: PromptSection[] = [
    { id: 'base', order: 100, source: 'base', text: basePrompt },
    { id: 'role', order: 200, source: 'role', text: role },
    { id: 'delivery', order: 900, source: 'delivery', text: delivery },
  ];
  const registered = new Map<string, Guidance>();
  for (const item of guidance) {
    const existing = registered.get(item.id);
    if (existing === item) continue;
    if (existing || sections.some(({ id }) => id === item.id)) throw Error('GUIDANCE_CONFLICT ' + item.id);
    registered.set(item.id, item);
    sections.push({ id: item.id, order: item.order, source: 'capability', text: item.render(available) });
  }
  const nonempty = sections
    .filter(({ text }) => text.trim())
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : Number(a.id > b.id)));
  return { sections: nonempty, system: nonempty.map(({ text }) => text).join('\n\n') };
}
