import type {
  TemplateUpgradeField,
  TemplateUpgradeResource,
  TemplateUpgradeSkipped,
  TemplateUpgradeSummary,
} from '@weave/contracts';
import type { ProjectTemplate } from './project-templates';

export type UpgradeResourceInput = {
  kind: 'agent' | 'workflow';
  id: string;
  version: number;
  value: unknown;
};

export type PlannedUpgrade = {
  kind: 'agent' | 'workflow';
  id: string;
  /** 工程当前资源版本，写入新版本时据此递增。 */
  version: number;
  name: string;
  value: unknown;
  fields: string[];
};

export type TemplateUpgradePlan = {
  resources: TemplateUpgradeResource[];
  skipped: TemplateUpgradeSkipped[];
  planned: PlannedUpgrade[];
  summary: TemplateUpgradeSummary;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** 与键顺序无关的 JSON 比较；`undefined` 与缺失按同一等价类处理。 */
function canonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(record[key]))
      .join(',') +
    '}'
  );
}

const same = (left: unknown, right: unknown) => canonical(left) === canonical(right);

function orderedKeys(...sources: (Record<string, unknown> | undefined)[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    if (!source) continue;
    for (const key of Object.keys(source)) {
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function resourceName(value: unknown, id: string): string {
  if (isRecord(value) && typeof value.name === 'string' && value.name.trim()) return value.name.trim();
  return id;
}

type LegacyResource = { value: unknown };

function diffValue(
  projectValue: unknown,
  currentValue: unknown,
  legacy: LegacyResource | undefined,
): {
  fields: TemplateUpgradeField[];
  upgradeableFields: string[];
  customFields: string[];
  value: unknown;
  name: string;
  changed: boolean;
} {
  const legacyKnown = legacy !== undefined;
  const project = isRecord(projectValue) ? projectValue : undefined;
  const current = isRecord(currentValue) ? currentValue : undefined;
  const legacyRecord = isRecord(legacy?.value) ? (legacy!.value as Record<string, unknown>) : undefined;
  if (!project || !current) {
    // 非对象资源无法逐字段比较：只有与旧模板完全一致时才整体升级，否则按自定义保留。
    const fields: TemplateUpgradeField[] = [];
    const upgradeable = legacyKnown && same(projectValue, legacy!.value);
    if (!same(projectValue, currentValue)) {
      fields.push({
        field: '(value)',
        status: upgradeable ? 'upgradeable' : 'custom',
        before: projectValue,
        after: currentValue,
        ...(legacyKnown ? { legacy: legacy!.value } : {}),
      });
    }
    const upgradeableFields = upgradeable && fields.length ? ['(value)'] : [];
    return {
      fields,
      upgradeableFields,
      customFields: fields
        .filter((entry) => entry.status === 'custom')
        .map((entry) => entry.field),
      value: upgradeable ? structuredClone(currentValue) : structuredClone(projectValue),
      name: resourceName(upgradeable ? currentValue : projectValue, ''),
      changed: upgradeableFields.length > 0,
    };
  }
  const fields: TemplateUpgradeField[] = [];
  const upgradeableFields: string[] = [];
  const customFields: string[] = [];
  const merged = structuredClone(project) as Record<string, unknown>;
  for (const key of orderedKeys(current, legacyRecord, project)) {
    const projectField = project[key];
    const currentField = current[key];
    if (same(projectField, currentField)) continue;
    // 旧模板快照存在且该资源声明了同一字段时，才把“等于旧值”视为可确认的旧模板内容；
    // 快照缺失、资源是后来新增的、或工程字段与新旧值都不同，一律按自定义保留。
    const upgradeable = legacyRecord !== undefined && same(projectField, legacyRecord[key]);
    fields.push({
      field: key,
      status: upgradeable ? 'upgradeable' : 'custom',
      before: projectField,
      after: currentField,
      ...(legacyRecord !== undefined ? { legacy: legacyRecord[key] } : {}),
    });
    if (upgradeable) {
      upgradeableFields.push(key);
      if (currentField === undefined) delete merged[key];
      else merged[key] = structuredClone(currentField);
    } else {
      customFields.push(key);
    }
  }
  return {
    fields,
    upgradeableFields,
    customFields,
    value: merged,
    name: resourceName(merged, ''),
    changed: upgradeableFields.length > 0,
  };
}

/**
 * 把模板声明、当前工程副本、当前模板与旧模板快照做三路比较。只对同名资源逐字段合并，
 * 缺失或额外的工程资源只报告，不作为新增或删除目标。
 */
export function planTemplateUpgrade(input: {
  template: ProjectTemplate;
  legacy?: ProjectTemplate;
  projectAgents: UpgradeResourceInput[];
  projectWorkflows: UpgradeResourceInput[];
}): TemplateUpgradePlan {
  const resources: TemplateUpgradeResource[] = [];
  const skipped: TemplateUpgradeSkipped[] = [];
  const planned: PlannedUpgrade[] = [];
  for (const kind of ['agent', 'workflow'] as const) {
    const declared = kind === 'agent' ? input.template.agents : input.template.workflows;
    const legacyDeclared = kind === 'agent' ? input.legacy?.agents : input.legacy?.workflows;
    const projectDeclared = kind === 'agent' ? input.projectAgents : input.projectWorkflows;
    const projectById = new Map(projectDeclared.map((entry) => [entry.id, entry]));
    const legacyById = new Map<string, LegacyResource>(
      (legacyDeclared ?? []).map((entry) => [entry.id, { value: entry.value }]),
    );
    const declaredIds = new Set(declared.map((entry) => entry.id));
    for (const entry of declared) {
      const project = projectById.get(entry.id);
      if (!project) {
        skipped.push({ kind, id: entry.id, reason: 'missing' });
        continue;
      }
      const diff = diffValue(project.value, entry.value, legacyById.get(entry.id));
      const name = diff.name || project.id;
      const status: TemplateUpgradeResource['status'] = diff.upgradeableFields.length
        ? 'upgradeable'
        : diff.customFields.length
          ? 'custom'
          : 'current';
      resources.push({
        kind,
        id: project.id,
        name,
        status,
        currentVersion: project.version,
        upgradeableFields: diff.upgradeableFields,
        customFields: diff.customFields,
        fields: diff.fields,
      });
      if (diff.changed) {
        planned.push({
          kind,
          id: project.id,
          version: project.version,
          name,
          value: diff.value,
          fields: diff.upgradeableFields,
        });
      }
    }
    for (const project of projectDeclared) {
      if (declaredIds.has(project.id)) continue;
      skipped.push({ kind, id: project.id, reason: 'extra' });
    }
  }
  return {
    resources,
    skipped,
    planned,
    summary: {
      upgradeable: resources.filter((resource) => resource.upgradeableFields.length > 0).length,
      custom: resources.filter((resource) => resource.customFields.length > 0).length,
      current: resources.filter((resource) => resource.fields.length === 0).length,
      fields: resources.reduce((count, resource) => count + resource.fields.length, 0),
    },
  };
}
