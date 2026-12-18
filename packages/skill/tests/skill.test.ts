import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SkillRegistry,
  bundleDigest,
  contentDigest,
  decodeSkillKey,
  isSkillName,
  parseSkillMeta,
  parseSkillFlag,
  skillKey,
  sourceTier,
  isWritableSource,
  type SkillCandidate,
  type SkillProvider,
  type SkillProviderObservation,
} from '@weave/skill';

function meta(name: string, description = `${name} description`) {
  const parsed = parseSkillMeta({ name, description });
  assert.ok(parsed.meta);
  return parsed.meta;
}

function candidate(source: SkillCandidate['source'], id: string, options: { priority?: number; digest?: string } = {}): SkillCandidate {
  const m = meta(id);
  return {
    source,
    id,
    skillKey: skillKey(source, id),
    provider: `provider-${source}`,
    meta: m,
    digest: options.digest ?? contentDigest(source + ':' + id),
    files: [],
    resources: [],
    ...(options.priority === undefined ? {} : { priority: options.priority }),
  };
}

function provider(source: SkillProvider['source'] & string, candidates: SkillCandidate[], complete = true): SkillProvider & { resolved: string[] } {
  const resolved: string[] = [];
  return {
    name: `provider-${source}`,
    source,
    resolved,
    async list(): Promise<SkillProviderObservation> {
      return { candidates, complete, diagnostics: complete ? [] : [{ code: 'SKILL_ROOT_UNREADABLE', message: 'missing root', source }] };
    },
    async resolve(item) {
      resolved.push(`${item.source}/${item.id}`);
      return { ...item, content: `body:${item.source}/${item.id}` };
    },
  };
}

test('frontmatter meta defaults, boolean variants, unknown metadata and diagnostics', () => {
  const defaults = parseSkillMeta({ name: ' code-review ', description: ' 审查 ', 'allowed-tools': ['read'] });
  assert.equal(defaults.diagnostics.length, 0);
  assert.deepEqual(defaults.meta, {
    name: 'code-review',
    description: '审查',
    disableModelInvocation: false,
    userInvocable: true,
    modelInvocable: true,
    metadata: { 'allowed-tools': ['read'] },
  });
  for (const [value, expected] of [
    [true, true], [false, false], ['TRUE', true], ['Yes', true], ['on', true], ['1', true], [1, true],
    ['no', false], ['OFF', false], ['0', false], [0, false],
  ] as const) {
    assert.equal(parseSkillFlag(value), expected);
  }
  assert.equal(parseSkillFlag('maybe'), undefined);
  const parsed = parseSkillMeta({
    name: 'x',
    description: 'd',
    'disable-model-invocation': 'yes',
    'user-invocable': 'off',
    whenToUse: ' when ',
    custom: { nested: true },
  });
  assert.equal(parsed.meta?.disableModelInvocation, true);
  assert.equal(parsed.meta?.modelInvocable, false);
  assert.equal(parsed.meta?.userInvocable, false);
  assert.equal(parsed.meta?.whenToUse, 'when');
  assert.deepEqual(parsed.meta?.metadata, { custom: { nested: true } });

  const bad = parseSkillMeta({ name: 'x', description: 'd', 'disable-model-invocation': 'enabled' });
  assert.equal(bad.meta, undefined);
  assert.equal(bad.diagnostics[0]?.code, 'SKILL_INVALID_BOOLEAN');
  assert.equal(bad.diagnostics[0]?.field, 'disable-model-invocation');

  const missing = parseSkillMeta({ name: ' ', description: '' });
  assert.equal(missing.meta, undefined);
  assert.equal(missing.diagnostics.filter(item => item.code === 'SKILL_MISSING_FIELD').length, 2);
  assert.equal(isSkillName('code-review'), true);
  assert.equal(isSkillName('-bad'), false);
  assert.equal(isSkillName('bad--name'), false);
  assert.equal(isSkillName('a'.repeat(65)), false);
});

test('skillKey is stable, URL-safe and reversible', () => {
  const key = skillKey('project', 'code-review');
  assert.equal(key, skillKey('project', 'code-review'));
  assert.match(key, /^s-[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeSkillKey(key), { source: 'project', id: 'code-review' });
  assert.equal(decodeSkillKey('bad'), undefined);
  assert.notEqual(skillKey('project', 'a'), skillKey('local', 'a'));
  assert.equal(sourceTier('project'), 0);
  assert.equal(sourceTier('custom:team'), 2);
  assert.equal(sourceTier('builtin'), 5);
  assert.equal(isWritableSource('project'), true);
  assert.equal(isWritableSource('local'), true);
  assert.equal(isWritableSource('project-agents'), false);
});

test('registry merges sources by priority and keeps alternatives', async () => {
  const registry = new SkillRegistry([
    provider('builtin', [candidate('builtin', 'code-review')]),
    provider('project', [candidate('project', 'code-review')]),
    provider('project-agents', [candidate('project-agents', 'code-review')]),
    provider('custom:team', [candidate('custom:team', 'code-review')]),
    provider('local', [candidate('local', 'code-review')]),
    provider('user-agents', [candidate('user-agents', 'code-review')]),
  ]);
  const catalog = await registry.list();
  assert.equal(catalog.complete, true);
  assert.equal(catalog.items.length, 1);
  const item = catalog.items[0]!;
  assert.equal(item.candidate.source, 'project');
  assert.deepEqual(item.alternatives.map(entry => entry.source), ['project-agents', 'custom:team', 'local', 'user-agents', 'builtin']);
  assert.equal(catalog.candidates.length, 6);
  const resolved = await registry.resolve('code-review');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.ok && resolved.skill.content, 'body:project/code-review');
  assert.equal(resolved.ok && resolved.alternatives.length, 5);
  // Same-id binding prohibits fallback: a missing fixed source must fail even though project has the id.
  const missing = await registry.resolve({ source: 'project-agents', id: 'absent' });
  assert.equal(missing.ok, false);
  assert.equal(missing.ok === false && missing.diagnostics[0]?.code, 'SKILL_NOT_FOUND');
  const noSource = new SkillRegistry([provider('project', [candidate('project', 'only')])]);
  const fixed = await noSource.resolve({ source: 'local', id: 'only' });
  assert.equal(fixed.ok, false);
  assert.equal(fixed.ok === false && fixed.diagnostics[0]?.code, 'SKILL_SOURCE_MISSING');
  assert.equal(fixed.ok === false && fixed.diagnostics[0]?.source, 'local');
});

test('custom sources keep explicit priority order', async () => {
  const second = { ...candidate('custom:b', 'shared'), provider: 'provider-custom:b', priority: 1 };
  const first = { ...candidate('custom:a', 'shared'), provider: 'provider-custom:a', priority: 0 };
  const registry = new SkillRegistry([
    { ...provider('custom:b', [second]), priority: 0 } as SkillProvider,
    { ...provider('custom:a', [first]), priority: 1 } as SkillProvider,
  ]);
  const catalog = await registry.list();
  assert.equal(catalog.items[0]?.candidate.source, 'custom:a');
  assert.equal(catalog.items[0]?.alternatives[0]?.source, 'custom:b');
});

test('same-source duplicates are both reported as conflicts and select no default', async () => {
  const a = { ...candidate('project', 'dup'), path: '/root/dup/SKILL.md' };
  const b = { ...candidate('project', 'dup'), path: '/root/dup.md', digest: contentDigest('flat') };
  const registry = new SkillRegistry([provider('project', [a, b]), provider('local', [candidate('local', 'dup')])]);
  const catalog = await registry.list();
  assert.equal(catalog.items[0]?.candidate.source, 'local');
  assert.equal(catalog.items[0]?.alternatives.length, 2);
  assert.equal(catalog.conflicts.length, 1);
  assert.equal(catalog.conflicts[0]?.candidates.length, 2);
  assert.ok(catalog.diagnostics.some(item => item.code === 'SKILL_DUPLICATE' && item.references?.length === 2));
  const fixed = await registry.resolve({ source: 'project', id: 'dup' });
  assert.equal(fixed.ok, false);
  assert.equal(fixed.ok === false && fixed.diagnostics[0]?.code, 'SKILL_DUPLICATE');
});

test('incomplete observations, provider failure and deterministic revision', async () => {
  const base = [provider('project', [candidate('project', 'a')])];
  const registry = new SkillRegistry(base);
  const first = await registry.list();
  const second = await registry.list();
  assert.equal(first.revision, second.revision);
  assert.match(first.revision, /^sha256:[0-9a-f]{64}$/);
  const partial = await new SkillRegistry([provider('project', [candidate('project', 'a')], false)]).list();
  assert.equal(partial.complete, false);
  assert.ok(partial.diagnostics.some(item => item.code === 'SKILL_ROOT_UNREADABLE'));
  const failing: SkillProvider = {
    name: 'broken',
    source: 'local',
    async list() { throw new Error('boom'); },
    async resolve() { return undefined; },
  };
  const failed = await new SkillRegistry([provider('project', [candidate('project', 'a')]), failing]).list();
  assert.equal(failed.complete, false);
  assert.ok(failed.diagnostics.some(item => item.code === 'SKILL_PROVIDER_FAILED'));
  assert.equal(failed.items[0]?.candidate.source, 'project');
  assert.equal(bundleDigest([
    { path: 'b.txt', bytes: 2, digest: contentDigest('b') },
    { path: 'a.txt', bytes: 1, digest: contentDigest('a') },
  ]), bundleDigest([
    { path: 'a.txt', bytes: 1, digest: contentDigest('a') },
    { path: 'b.txt', bytes: 2, digest: contentDigest('b') },
  ]));
});
