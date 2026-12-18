import assert from 'node:assert/strict';
import test from 'node:test';
import { Registry, batch, dispatch } from '@weave/tool';
import { parseSkillMeta, skillKey, type SkillMeta } from '@weave/skill';
import { createSkillTools, isSafeSkillResourcePath, type BoundSkill, type SkillToolScope } from '@weave/tool-skill';

function makeMeta(fields: Record<string, unknown>): SkillMeta {
  const parsed = parseSkillMeta(fields);
  assert.ok(parsed.meta);
  return parsed.meta;
}

function boundSkill(overrides: Partial<BoundSkill> = {}): BoundSkill {
  const id = overrides.id ?? 'review';
  const meta = overrides.meta ?? makeMeta({ name: id, description: '审查代码', whenToUse: '合并前' });
  return {
    source: 'project',
    id,
    skillKey: skillKey('project', id),
    meta,
    digest: 'sha256:' + 'a'.repeat(64),
    content: '先阅读测试。\n读取 references/severity.md。',
    resources: [
      { path: 'references/severity.md', bytes: 12, digest: 'sha256:' + 'b'.repeat(64) },
      { path: 'data.bin', bytes: 3, binary: true },
    ],
    ...overrides,
  };
}

function harness(scope: SkillToolScope) {
  const tools = new Registry(createSkillTools(scope));
  async function invoke(name: string, args: Record<string, unknown>) {
    const request = batch(tools, [{ id: `${name}-${Math.random()}`, name, arguments: args }]);
    await dispatch(request, tools);
    return request.entries[0]!.result!;
  }
  return { tools, invoke };
}

test('skill loads bound content and reports resources, flags and loaded state', async () => {
  const loaded: string[] = [];
  const scope: SkillToolScope = {
    skills: [boundSkill()],
    onLoaded: skill => { loaded.push(skill.skillKey); },
  };
  const { invoke } = harness(scope);
  const first = await invoke('skill', { name: 'review' });
  assert.equal(first.status, 'success');
  assert.equal(first.status === 'success' && (first.data as { name: string }).name, 'review');
  assert.equal(first.status === 'success' && (first.data as { alreadyLoaded: boolean }).alreadyLoaded, false);
  assert.deepEqual(first.status === 'success' && (first.data as { resources: string[] }).resources, ['data.bin', 'references/severity.md']);
  assert.ok(first.modelContent.includes('先阅读测试。'));
  assert.ok(first.modelContent.includes('source="project"'));
  assert.ok(first.modelContent.includes('<resources>'));
  assert.deepEqual(loaded, [skillKey('project', 'review')]);

  const second = await invoke('skill', { name: 'review' });
  assert.equal(second.status, 'success');
  assert.equal(second.status === 'success' && (second.data as { alreadyLoaded: boolean }).alreadyLoaded, true);
  assert.deepEqual(loaded, [skillKey('project', 'review')]);

  const externalScope: SkillToolScope = {
    skills: [boundSkill({ id: 'already' })],
    isLoaded: key => key === skillKey('project', 'already'),
  };
  const external = harness(externalScope);
  const result = await external.invoke('skill', { name: 'already' });
  assert.equal(result.status, 'success');
  assert.equal(result.status === 'success' && (result.data as { alreadyLoaded: boolean }).alreadyLoaded, true);
});

test('skill rejects unbound, disabled and model-non-invocable skills', async () => {
  const disabled = boundSkill({ id: 'disabled', enabled: false });
  const manual = boundSkill({ id: 'manual', meta: makeMeta({ name: 'manual', description: 'd', 'disable-model-invocation': true }) });
  const { invoke } = harness({ skills: [disabled, manual] });
  const unbound = await invoke('skill', { name: 'unknown' });
  assert.equal(unbound.status, 'error');
  assert.equal(unbound.status === 'error' && unbound.code, 'SKILL_NOT_BOUND');
  const disabledResult = await invoke('skill', { name: 'disabled' });
  assert.equal(disabledResult.status === 'error' && disabledResult.code, 'SKILL_DISABLED');
  const manualResult = await invoke('skill', { name: 'manual' });
  assert.equal(manualResult.status === 'error' && manualResult.code, 'SKILL_NOT_MODEL_INVOCABLE');
  const mode = harness({ skills: [boundSkill()], allowModelInvocation: () => false });
  const modeResult = await mode.invoke('skill', { name: 'review' });
  assert.equal(modeResult.status === 'error' && modeResult.code, 'SKILL_NOT_MODEL_INVOCABLE');
});

test('skill returns SKILL_TOO_LARGE without marking loaded when the body cannot fit', async () => {
  let loads = 0;
  const scope: SkillToolScope = {
    skills: [boundSkill()],
    budget: request => request.requestedChars - 1,
    onLoaded: () => { loads += 1; },
  };
  const { invoke } = harness(scope);
  const result = await invoke('skill', { name: 'review' });
  assert.equal(result.status, 'error');
  assert.equal(result.status === 'error' && result.code, 'SKILL_TOO_LARGE');
  assert.ok(result.modelContent.includes('SKILL_TOO_LARGE'));
  assert.ok(!result.modelContent.includes('先阅读测试。'));
  assert.equal(loads, 0);

  const booleanScope: SkillToolScope = { skills: [boundSkill()], budget: () => false };
  const rejected = await harness(booleanScope).invoke('skill', { name: 'review' });
  assert.equal(rejected.status === 'error' && rejected.code, 'SKILL_TOO_LARGE');
  const allowed = await harness({ skills: [boundSkill()], budget: () => true }).invoke('skill', { name: 'review' });
  assert.equal(allowed.status, 'success');
});

test('read_skill_resource enforces loaded state, fixed manifest, safe paths and budgets', async () => {
  const reads: string[] = [];
  const scope: SkillToolScope = {
    skills: [boundSkill()],
    readResource: (skill, path) => {
      reads.push(`${skill.id}:${path}`);
      if (path === 'references/severity.md') return { text: 'severity text', bytes: 13 };
      return undefined;
    },
  };
  const { invoke } = harness(scope);
  const beforeLoad = await invoke('read_skill_resource', { name: 'review', path: 'references/severity.md' });
  assert.equal(beforeLoad.status === 'error' && beforeLoad.code, 'SKILL_NOT_LOADED');
  assert.deepEqual(reads, []);

  await invoke('skill', { name: 'review' });
  const ok = await invoke('read_skill_resource', { name: 'review', path: 'references/severity.md' });
  assert.equal(ok.status, 'success');
  assert.ok(ok.modelContent.includes('severity text'));
  assert.deepEqual(reads, ['review:references/severity.md']);
  const binary = await invoke('read_skill_resource', { name: 'review', path: 'data.bin' });
  assert.equal(binary.status === 'error' && binary.code, 'SKILL_RESOURCE_UNSUPPORTED');
  for (const bad of ['../SKILL.md', '/etc/passwd', 'references\\severity.md', 'references/../../x', 'references//severity.md']) {
    const denied = await invoke('read_skill_resource', { name: 'review', path: bad });
    assert.equal(denied.status === 'error' && denied.code, 'SKILL_RESOURCE_DENIED', `path ${bad}`);
  }
  const missing = await invoke('read_skill_resource', { name: 'review', path: 'references/other.md' });
  assert.equal(missing.status === 'error' && missing.code, 'SKILL_RESOURCE_NOT_FOUND');
  assert.deepEqual(reads, ['review:references/severity.md']);
  assert.equal(isSafeSkillResourcePath('a/b.md'), true);
  assert.equal(isSafeSkillResourcePath('/a.md'), false);

  const budgeted = harness({
    skills: [boundSkill()],
    readResource: () => ({ text: 'too much' }),
    budget: request => request.tool === 'skill' ? true : 1,
  });
  await budgeted.invoke('skill', { name: 'review' });
  const tooLarge = await budgeted.invoke('read_skill_resource', { name: 'review', path: 'references/severity.md' });
  assert.equal(tooLarge.status === 'error' && tooLarge.code, 'SKILL_TOO_LARGE');
  const unsupported = harness({ skills: [boundSkill()], readResource: () => ({ binary: true, bytes: 2 }) });
  await unsupported.invoke('skill', { name: 'review' });
  const binaryCallback = await unsupported.invoke('read_skill_resource', { name: 'review', path: 'references/severity.md' });
  assert.equal(binaryCallback.status === 'error' && binaryCallback.code, 'SKILL_RESOURCE_UNSUPPORTED');
});

test('duplicate bound ids and invalid ids are rejected', () => {
  assert.throws(() => createSkillTools({ skills: [boundSkill(), boundSkill()] }), /duplicate bound skill/);
  const invalidMeta = boundSkill({ id: 'valid' });
  const invalid = { ...invalidMeta, id: 'Bad_Name' };
  assert.throws(() => createSkillTools({ skills: [invalid] }), /invalid bound skill/);
});
