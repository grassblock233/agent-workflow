import { fail, implement, ok, schema, type Tool } from '@weave/tool';
import { isSkillName, type SkillMeta, type SkillSource } from '@weave/skill';

export type BoundSkillResource = {
  /** Relative, `/`-separated path. */
  path: string;
  bytes?: number;
  digest?: string;
  /** Binary attachments are listed but cannot be read as text. */
  binary?: boolean;
};

export type BoundSkill = {
  source: SkillSource;
  id: string;
  skillKey: string;
  meta: SkillMeta;
  digest: string;
  /** Fixed instruction body captured for this instance. */
  content: string;
  resources?: readonly BoundSkillResource[];
  /** Defaults to true. A disabled binding is rejected by both tools. */
  enabled?: boolean;
};

export type SkillBudgetRequest = {
  tool: 'skill' | 'read_skill_resource';
  skill: BoundSkill;
  requestedChars: number;
  path?: string;
};

export type SkillBudgetDecision =
  | boolean
  | number
  | { allowed?: boolean; maxChars?: number; reason?: string };

export type ResourceReadResult = {
  text?: string;
  bytes?: number;
  binary?: boolean;
  unsupported?: boolean;
};

/**
 * Per-instance skill capability surface. Content and resource lists are fixed
 * snapshots supplied by the caller; the tools never touch the filesystem.
 */
export type SkillToolScope = {
  skills: readonly BoundSkill[];
  /** Optional extra mode check; false rejects model invocation for that skill. */
  allowModelInvocation?: (skill: BoundSkill) => boolean;
  /** Read-only resource reader; receives only paths that passed the fixed manifest check. */
  readResource?: (skill: BoundSkill, path: string, signal?: AbortSignal) => ResourceReadResult | undefined | Promise<ResourceReadResult | undefined>;
  /** Remaining-character budget callback. Number means allowed chars; false or a smaller max rejects. */
  budget?: (request: SkillBudgetRequest) => SkillBudgetDecision;
  /** Initial/current loaded set managed by the caller. */
  isLoaded?: (skillKey: string) => boolean;
  /** Narrow callback invoked once when a skill body is first loaded by this tool instance. */
  onLoaded?: (skill: BoundSkill) => void | Promise<void>;
};

export function isSafeSkillResourcePath(path: string): boolean {
  if (path === '' || path.includes('\0') || path.includes('\\') || path.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  const segments = path.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return false;
  return !segments.some(segment => /[\u0000-\u001f\u007f]/.test(segment));
}

function chars(value: string): number {
  return Array.from(value).length;
}

function escapeAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

function budgetAllows(scope: SkillToolScope, request: SkillBudgetRequest): { allowed: boolean; maxChars?: number; reason?: string } {
  if (scope.budget === undefined) return { allowed: true };
  let decision: SkillBudgetDecision;
  try {
    decision = scope.budget(request);
  } catch {
    return { allowed: false, reason: 'budget callback failed' };
  }
  if (typeof decision === 'boolean') return { allowed: decision };
  if (typeof decision === 'number') {
    return decision >= request.requestedChars ? { allowed: true, maxChars: decision } : { allowed: false, maxChars: decision };
  }
  if (decision.allowed === false) return { allowed: false, ...(decision.maxChars === undefined ? {} : { maxChars: decision.maxChars }), ...(decision.reason === undefined ? {} : { reason: decision.reason }) };
  if (decision.maxChars !== undefined && decision.maxChars < request.requestedChars) return { allowed: false, maxChars: decision.maxChars };
  return { allowed: true, ...(decision.maxChars === undefined ? {} : { maxChars: decision.maxChars }) };
}

function renderSkillBody(skill: BoundSkill, alreadyLoaded: boolean): string {
  const resources = [...(skill.resources ?? [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const lines = [
    `<skill_content name="${escapeAttr(skill.id)}" source="${escapeAttr(skill.source)}" digest="${escapeAttr(skill.digest)}">`,
    `<source>${skill.source}</source>`,
    `<description>${skill.meta.description}</description>`,
    ...(skill.meta.whenToUse === undefined ? [] : [`<when_to_use>${skill.meta.whenToUse}</when_to_use>`]),
    `<resources>${resources.length === 0 ? 'none' : ''}</resources>`,
    ...resources.map(resource => `- ${resource.path}${resource.binary === true ? ' (binary; unsupported for text reading)' : ''}`),
    alreadyLoaded ? '<already_loaded>true</already_loaded>' : '',
    '<skill_instructions>',
    skill.content,
    '</skill_instructions>',
    '</skill_content>',
  ];
  return lines.filter(line => line !== '').join('\n');
}

function renderResourceBody(skill: BoundSkill, path: string, text: string): string {
  return `<skill_resource name="${escapeAttr(skill.id)}" path="${escapeAttr(path)}">\n${text}\n</skill_resource>`;
}

export type SkillToolDefinitions = {
  skill: { name: 'skill'; description: string; parameters: Record<string, unknown> };
  readSkillResource: { name: 'read_skill_resource'; description: string; parameters: Record<string, unknown> };
};

export function skillToolDefinition(): SkillToolDefinitions['skill'] {
  return {
    name: 'skill',
    description: '加载当前实例已绑定的技能正文。只加载允许模型调用且未禁用的技能；正文必须完整进入本轮预算。',
    parameters: schema({ name: { type: 'string', minLength: 1, description: '绑定技能的 id。' } }, ['name']),
  };
}

export function readSkillResourceDefinition(): SkillToolDefinitions['readSkillResource'] {
  return {
    name: 'read_skill_resource',
    description: '读取当前实例已加载技能清单中的固定文本资源。只接受相对路径，拒绝越界、符号链接、特殊文件和二进制内容。',
    parameters: schema({
      name: { type: 'string', minLength: 1, description: '已加载技能的 id。' },
      path: { type: 'string', minLength: 1, description: '技能清单中的相对路径。' },
    }, ['name', 'path']),
  };
}

/**
 * Create the two skill tools for one instance scope. Bindings, content and
 * resource manifests are captured now; the tools reject unbound, disabled,
 * non-model-invocable skills and paths outside the fixed manifest.
 */
export function createSkillTools(scope: SkillToolScope): Tool[] {
  const bound = new Map<string, BoundSkill>();
  for (const skill of scope.skills) {
    if (!isSkillName(skill.id)) throw new Error(`invalid bound skill id "${skill.id}"`);
    if (bound.has(skill.id)) throw new Error(`duplicate bound skill id "${skill.id}"`);
    bound.set(skill.id, skill);
  }
  const localLoaded = new Set<string>();
  const isLoaded = (skill: BoundSkill): boolean => localLoaded.has(skill.skillKey) || scope.isLoaded?.(skill.skillKey) === true;
  const markLoaded = (skill: BoundSkill): boolean => {
    if (isLoaded(skill)) return false;
    localLoaded.add(skill.skillKey);
    return true;
  };

  const skillTool = implement<{ name: string }>(skillToolDefinition(), async ({ name }, ctx) => {
    const skill = bound.get(name);
    if (skill === undefined) return fail('SKILL_NOT_BOUND', { name }, `SKILL_NOT_BOUND: skill "${name}" is not bound to this instance.`);
    if (skill.enabled === false) return fail('SKILL_DISABLED', { name, source: skill.source }, `SKILL_DISABLED: skill "${name}" is disabled.`);
    if (!skill.meta.modelInvocable || skill.meta.disableModelInvocation || scope.allowModelInvocation?.(skill) === false) {
      return fail('SKILL_NOT_MODEL_INVOCABLE', { name, source: skill.source }, `SKILL_NOT_MODEL_INVOCABLE: skill "${name}" is not allowed for model invocation.`);
    }
    const alreadyLoaded = isLoaded(skill);
    const modelContent = renderSkillBody(skill, alreadyLoaded);
    const requestedChars = chars(modelContent);
    const decision = budgetAllows(scope, { tool: 'skill', skill, requestedChars });
    if (!decision.allowed) {
      return fail(
        'SKILL_TOO_LARGE',
        { name, source: skill.source, requestedChars, ...(decision.maxChars === undefined ? {} : { maxChars: decision.maxChars }), ...(decision.reason === undefined ? {} : { reason: decision.reason }) },
        `SKILL_TOO_LARGE: skill "${name}" body (${requestedChars} characters) cannot fit completely in the remaining budget${decision.maxChars === undefined ? '' : ` of ${decision.maxChars} characters`}. Split the skill into smaller resources or reduce the body; the truncated body was not treated as loaded.`,
      );
    }
    const firstLoad = markLoaded(skill);
    if (firstLoad) {
      try {
        await scope.onLoaded?.(skill);
      } catch {
        localLoaded.delete(skill.skillKey);
        return fail('SKILL_LOAD_FAILED', { name, source: skill.source }, `SKILL_LOAD_FAILED: skill "${name}" was read but the loaded state could not be recorded.`);
      }
    }
    const resources = [...(skill.resources ?? [])].map(resource => resource.path).sort();
    return ok(
      {
        name: skill.id,
        source: skill.source,
        skillKey: skill.skillKey,
        digest: skill.digest,
        description: skill.meta.description,
        ...(skill.meta.whenToUse === undefined ? {} : { whenToUse: skill.meta.whenToUse }),
        resources,
        alreadyLoaded,
      },
      modelContent,
    );
  });

  const resourceTool = implement<{ name: string; path: string }>(readSkillResourceDefinition(), async ({ name, path }, ctx) => {
    const skill = bound.get(name);
    if (skill === undefined) return fail('SKILL_NOT_BOUND', { name }, `SKILL_NOT_BOUND: skill "${name}" is not bound to this instance.`);
    if (skill.enabled === false) return fail('SKILL_DISABLED', { name, source: skill.source }, `SKILL_DISABLED: skill "${name}" is disabled.`);
    if (!skill.meta.modelInvocable || skill.meta.disableModelInvocation || scope.allowModelInvocation?.(skill) === false) {
      return fail('SKILL_NOT_MODEL_INVOCABLE', { name, source: skill.source }, `SKILL_NOT_MODEL_INVOCABLE: skill "${name}" is not allowed for model invocation.`);
    }
    if (!isSafeSkillResourcePath(path)) {
      return fail('SKILL_RESOURCE_DENIED', { name, path }, `SKILL_RESOURCE_DENIED: resource path "${path}" must be a safe relative path inside the fixed manifest.`);
    }
    const resource = (skill.resources ?? []).find(item => item.path === path);
    if (resource === undefined) {
      return fail('SKILL_RESOURCE_NOT_FOUND', { name, path }, `SKILL_RESOURCE_NOT_FOUND: resource "${path}" is not listed for skill "${name}".`);
    }
    if (!isLoaded(skill)) {
      return fail('SKILL_NOT_LOADED', { name, path }, `SKILL_NOT_LOADED: load skill "${name}" before reading its resources.`);
    }
    if (resource.binary === true) {
      return fail('SKILL_RESOURCE_UNSUPPORTED', { name, path, bytes: resource.bytes }, `SKILL_RESOURCE_UNSUPPORTED: resource "${path}" is a binary attachment and cannot be read as text.`);
    }
    if (scope.readResource === undefined) {
      return fail('SKILL_RESOURCE_UNSUPPORTED', { name, path }, `SKILL_RESOURCE_UNSUPPORTED: no read-only resource reader is available for skill "${name}".`);
    }
    let read: ResourceReadResult | undefined;
    try {
      read = await scope.readResource(skill, path, ctx.signal);
    } catch (error) {
      return fail('SKILL_RESOURCE_READ_FAILED', { name, path }, `SKILL_RESOURCE_READ_FAILED: cannot read resource "${path}": ${error instanceof Error ? error.message : String(error)}`);
    }
    if (read === undefined) {
      return fail('SKILL_RESOURCE_NOT_FOUND', { name, path }, `SKILL_RESOURCE_NOT_FOUND: resource "${path}" is not available in the fixed snapshot.`);
    }
    if (read.binary === true || read.unsupported === true || typeof read.text !== 'string') {
      return fail('SKILL_RESOURCE_UNSUPPORTED', { name, path, ...(read.bytes === undefined ? {} : { bytes: read.bytes }) }, `SKILL_RESOURCE_UNSUPPORTED: resource "${path}" is a binary or unsupported attachment and cannot be read as text.`);
    }
    const modelContent = renderResourceBody(skill, path, read.text);
    const requestedChars = chars(modelContent);
    const decision = budgetAllows(scope, { tool: 'read_skill_resource', skill, requestedChars, path });
    if (!decision.allowed) {
      return fail(
        'SKILL_TOO_LARGE',
        { name, path, requestedChars, ...(decision.maxChars === undefined ? {} : { maxChars: decision.maxChars }), ...(decision.reason === undefined ? {} : { reason: decision.reason }) },
        `SKILL_TOO_LARGE: resource "${path}" (${requestedChars} characters) cannot fit completely in the remaining budget${decision.maxChars === undefined ? '' : ` of ${decision.maxChars} characters`}. Read a smaller resource or split the skill.`,
      );
    }
    return ok(
      {
        name: skill.id,
        source: skill.source,
        path,
        bytes: read.bytes ?? Buffer.byteLength(read.text, 'utf8'),
      },
      modelContent,
    );
  });

  return [skillTool, resourceTool];
}
