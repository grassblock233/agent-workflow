import test from 'node:test';
import assert from 'node:assert/strict';
import {defaults} from '../src/server/runs/diagram.ts';
import {analysisPrompts, executionPrompts, hostPrompts, presetPrompts, presetRoles} from '../src/server/runs/agent-prompts.ts';

test('新默认图使用集中管理的角色与系统提示词', () => {
  for (const kind of ['analysis', 'execution'] as const) {
    const graph = defaults(kind);
    for (const agent of graph.agents) {
      assert.equal(agent.role, presetRoles[agent.id as keyof typeof presetRoles]);
      assert.equal(agent.prompt, presetPrompts[agent.id as keyof typeof presetPrompts]);
    }
  }
});

test('各工作流阶段提示词与宿主公共约束集中导出', () => {
  assert.match(analysisPrompts.clarify, /ask_user/);
  assert.match(analysisPrompts.agenda(false), /议题/);
  assert.match(analysisPrompts.agenda(true), /待核查/);
  assert.match(executionPrompts.inspection, /requiredTestCommands/);
  assert.match(hostPrompts.executionSuffix, /合法 JSON/);
  assert.match(hostPrompts.repair('审查者', '契约', false), /只修复最终回复/);
});
