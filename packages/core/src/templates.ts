import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '@weave/dao';
import { modules, records, stages } from '@weave/workflow-modules';
import type { Extensions } from '@weave/runtime';
export const business: Extensions = { modules, records, stages, strictForms: true };
export function install(db: Database, root: string) {
  db.transaction(() => {
    for (const kind of ['agents', 'workflows']) {
      const key = kind === 'agents' ? 'agent-templates' : 'workflows';
      for (const name of readdirSync(join(root, kind), { withFileTypes: true })) {
        if (kind === 'agents' ? !name.name.endsWith('.json') : !name.isDirectory()) continue;
        const id = name.name.replace(/\.json$/, '');
        if (db.resource(key, id)) continue;
        const file = join(root, kind, name.name, ...(kind === 'agents' ? [] : ['workflow.json']));
        const value = JSON.parse(readFileSync(file, 'utf8'));
        db.publish(key, id, 0, { ...value, builtIn: true });
      }
    }
  });
}
