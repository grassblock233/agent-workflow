import type { Model } from '@weave/llm-api';
import type { Catalog, ModelResource, Provider, Resources } from '@weave/contracts';

export const builtins = [
  'read_file',
  'glob',
  'grep',
  'write_file',
  'apply_patch',
  'ask_user',
  'shell',
  'shell_stop',
];

export type CatalogKey = keyof Resources;

export const item = <K extends CatalogKey>(c: Catalog, key: K, id: string) => {
  const row = (c[key] as { id: string; version: number; value: Resources[K] }[]).find((r) => r.id === id);
  if (!row) throw Error('RESOURCE_NOT_FOUND ' + key + '/' + id);
  return row;
};

export function resolveModel(model: ModelResource, provider: Provider): Model {
  const { name, providerId, ...rest } = model;
  return {
    ...rest,
    provider: provider.vendor ?? providerId,
    baseURL: provider.baseURL,
    protocol: provider.protocol,
    credential: providerId,
  };
}
