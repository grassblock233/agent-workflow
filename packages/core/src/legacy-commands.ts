import type {
  Answer,
  ProviderConfiguration,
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
  if (name === 'runs' && !id && method === 'POST')
    return service.start(body as Parameters<Service['start']>[0], { subject: 'local', command, target, key, body });
  if (name === 'runs' && id && method === 'POST' && verb === 'retry' && !operation &&
      typeof body.failureId === 'string' && body.failureId.startsWith('archive/'))
    return service.retryArchived(id, body, { subject: 'local', command, target, key, body });
  // Defer validation errors until after the receipt lookup.
  const retry = name === 'runs' && id && method === 'POST' && verb === 'retry' && !operation
    ? await service.prepareRetry(id, body).catch(error => () => { throw error; })
    : undefined;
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
      if (collections.includes(name as Collection)) {
        const key = name as Collection;
        if (method === 'POST' && !id) {
          if (key === 'providers' && body.models !== undefined) {
            const config = body as ProviderConfiguration;
            if (typeof config.id !== 'string' || !Array.isArray(config.models) ||
                (!version && (!/^[a-z][a-z0-9_-]{0,63}$/.test(config.id) || config.id === 'default')))
              throw Error('INVALID_PROVIDER');
            if (config.key && (typeof config.key !== 'string' ||
                (config.key.length >= 8 && JSON.stringify([config.value, config.models]).includes(JSON.stringify(config.key).slice(1,-1)))))
              throw Error('INVALID_CREDENTIAL');
            const provider = service.library.publish('providers', config.value, config.id, version);
            for (const model of config.models) {
              const expected = numeric(model.expectedVersion);
              if (model.id !== undefined) {
                if (!model.id || !expected || service.library.current('models', model.id).value.providerId !== config.id)
                  throw Error('INVALID_MODEL');
              } else if (expected || !model.value) throw Error('INVALID_MODEL');
              if (model.value === null) {
                if (!model.id) throw Error('INVALID_MODEL');
                service.db.publish('models', model.id, expected, null, true);
                service.libraryChanged('models', model.id);
              } else {
                if (model.value.providerId !== config.id) throw Error('INVALID_MODEL');
                service.library.publish('models', model.value, model.id, expected);
              }
            }
            if (config.key !== undefined) service.library.setCredential(config.id, provider.version, config.key);
            return { reply: { id: config.id }, owner: key + '/' + config.id };
          }
          if (key === 'workflows') service.validate((body.value as Workflow).graph);
          const row = service.library.publish(
            key,
            body.value as Resources[Collection],
            body.id as string | undefined,
            version,
          );
          return { reply: row, owner: key + '/' + row.id };
        }
        if (id && method === 'DELETE' && !verb) {
          if (key === 'providers') {
            service.library.removeProvider(id, version);
            return { reply: { id, deleted: true } };
          }
          const current = service.library.current(key, id);
          if ('builtIn' in current.value && current.value.builtIn) throw Error('BUILTIN_READ_ONLY');
          service.db.publish(name, id, version, null, true);
          service.libraryChanged(key, id);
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
          return { reply, owner: key + '/' + id };
        }
      }
      if (name === 'runs') {
        if (id && method === 'PUT' && verb === 'shell-policy')
          return {
            reply: service.setShellPolicy(id, version, body.mode as ShellPolicy),
            owner: 'runs/' + id,
          };
        if (id && method === 'DELETE' && !verb) return { reply: service.remove(id, version) };
        if (id && method === 'POST' && ['pause', 'resume', 'cancel'].includes(verb ?? ''))
          return {
            reply: service.control(id, version, verb as 'pause' | 'resume' | 'cancel'),
            owner: 'runs/' + id,
          };
        if (id && method === 'POST' && verb === 'messages')
          return {
            reply: service.message(id, version, body, key),
            owner: 'runs/' + id,
          };
        if (retry) return { reply: retry(), owner: 'runs/' + id };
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
