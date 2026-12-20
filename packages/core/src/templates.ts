import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '@weave/dao';
import { modules } from '@weave/workflow-modules';
import type { Extensions } from '@weave/runtime';
export const business: Extensions = { modules };
export function install(db: Database, root: string) {
  db.transaction(() => {
    for (const kind of ['agents', 'workflows']) {
      const key = kind === 'agents' ? 'agent-templates' : 'workflows';
      for (const name of readdirSync(join(root, kind), { withFileTypes: true })) {
        if (kind === 'agents' ? !name.name.endsWith('.json') : !name.isDirectory()) continue;
        const id = name.name.replace(/\.json$/, '');
        const current = db.resource<{ builtIn?: boolean }>(key, id);
        if (current && (kind !== 'workflows' || current.deleted || !current.value.builtIn)) continue;
        const file = join(root, kind, name.name, ...(kind === 'agents' ? [] : ['text.json']));
        const value = JSON.parse(readFileSync(file, 'utf8'));
        const definition = { ...value, builtIn: true };
        if (!current || JSON.stringify(current.value) !== JSON.stringify(definition))
          db.publish(key, id, current?.version ?? 0, definition);
      }
    }
  });
}
