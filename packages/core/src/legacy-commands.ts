import type {
  Answer,
  Resources,
  ShellDecision,
  ShellPolicy,
  Workflow,
  Workspace,
} from '@weave/contracts';
import { collections, type Collection } from './catalog';
import type { Service } from './service';

type Change = { reply: unknown; owner?: string };
type Body = Record<string, unknown>;

export type LegacyRequest = {
  method: string;
  name: string;
  id?: string;
  verb?: string;
  operation?: string;
  action?: string;
  body: Body;
  key: string;
  command: string;
  target: string;
};

export type { Command } from '@weave/dao';

function numeric(value: unknown, fallback = 0) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_NUMBER');
  return n;
}

function parseAnswers(value: unknown): Answer {
  if (!Array.isArray(value)) return value as Answer;
  return Object.fromEntries(
    value.map((a) => [
      a.questionId,
      {
        selected: a.optionIds ?? [],
        ...(a.text !== undefined ? { text: a.text } : {}),
        ...(a.skip ? { skip: true } : {}),
      },
    ]),
  );
}

/**
 * Execute the legacy command boundary. The HTTP layer builds the command id, target and request
 * key from the route; receipt lookup, business dispatch, owner binding and post-commit effects
 * stay here with the database transaction.
 */
export async function executeLegacyCommand(service: Service, request: LegacyRequest): Promise<unknown> {
  const { method, name, id, verb, operation, action, command, target, key, body } = request;
  // Run read-only Git probes outside SQLite. A previous receipt still takes precedence.
  const reconcile =
    name === 'runs' && method === 'POST' && verb === 'operations' && action === 'reconcile'
      ? await service
          .prepareReconciliation(id!, operation!, body.expectedVersion as number, body.remark)
          .catch((error) => () => {
            throw error;
          })
      : undefined;
  return service.db.command(
    { subject: 'local', command, target, key, body },
    (): Change => {
      const version = numeric(body.expectedVersion);
      if (name === 'specs' && id === 'import' && method === 'POST')
        return {
          reply: service.documents.import(
            body.workspaceId as string,
            body.title as string,
            body.markdown as string,
            body.criteria as string[],
          ),
        };
      if (name === 'artifacts' && id && verb === 'retry' && method === 'POST')
        return { reply: service.documents.retry(id, version, body.action as string | undefined) };
      if (collections.includes(name as Collection)) {
        const key = name as Collection;
        if (method === 'POST' && !id) {
          if (key === 'workflows') service.validate((body.value as Workflow).graph);
          const row = service.library.publish(
            key,
            body.value as Resources[Collection],
            body.id as string | undefined,
            version,
          );
          if (key === 'workspaces') service.workspacePolicyChanged(row.id);
          return { reply: row, owner: key + '/' + row.id };
        }
        if (id && method === 'DELETE' && !verb) {
          const current = service.library.current(key, id);
          if ('builtIn' in current.value && current.value.builtIn) throw Error('BUILTIN_READ_ONLY');
          service.db.publish(name, id, version, null, true);
          if (key === 'workspaces') service.workspacePolicyChanged(id);
          return { reply: { id, deleted: true } };
        }
        if (method === 'PUT' && id && key === 'providers' && verb === 'credential')
          return {
            reply: service.library.setCredential(id, version, body.key as string),
            owner: key + '/' + id,
          };
        if (method === 'PUT' && id && key === 'workspaces' && verb === 'grants') {
          const w = service.library.current('workspaces', id);
          const reply = service.library.publish(
            'workspaces',
            { ...w.value, grants: body.grants as Workspace['grants'] },
            id,
            version,
          );
          service.workspacePolicyChanged(id);
          return { reply, owner: key + '/' + id };
        }
      }
      if (name === 'runs') {
        if (!id && method === 'POST') {
          const result = service.start(body as Parameters<Service['start']>[0]);
          return { reply: result, owner: 'runs/' + result.id };
        }
        if (id && method === 'PUT' && verb === 'shell-policy')
          return {
            reply: service.setShellPolicy(id, version, body.mode as ShellPolicy),
            owner: 'runs/' + id,
          };
        if (id && method === 'POST' && verb === 'rerun') {
          const result = service.rerun(id, version);
          return { reply: result, owner: 'runs/' + result.id };
        }
        if (id && method === 'DELETE' && !verb) return { reply: service.remove(id, version) };
        if (id && method === 'POST' && ['pause', 'resume', 'cancel'].includes(verb ?? ''))
          return {
            reply: service.control(id, version, verb as 'pause' | 'resume' | 'cancel'),
            owner: 'runs/' + id,
          };
        if (reconcile) return { reply: reconcile(), owner: 'runs/' + id };
      }
      if (
        name === 'interactions' &&
        id &&
        ((method === 'PUT' && verb === 'draft') || (method === 'POST' && verb === 'answer'))
      ) {
        return {
          reply: service.answer(
            id,
            version,
            parseAnswers(body.answers),
            verb === 'draft',
            body.decision as ShellDecision | undefined,
          ),
          owner: 'runs/' + service.db.lookup('interaction', id),
        };
      }
      throw Error('ENDPOINT_NOT_FOUND');
    },
  );
}
