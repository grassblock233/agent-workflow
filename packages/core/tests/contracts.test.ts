import test from 'node:test';
import assert from 'node:assert/strict';
import { deepseek } from '@weave/llm-api';
import type * as Contracts from '@weave/contracts';
import type * as Legacy from '../src/public';
import { PROJECT_FORMAT, LOCAL_FORMAT, RESOURCE_FORMAT, RUN_FORMAT } from '../src/index';
import * as legacyPublic from '../src/public';
import { toolLibrary, promptPreview } from '../src/tool-library';
import { builtins } from '../src/catalog';

type Assert<T extends true> = T;
type Extends<A, B> = [A] extends [B] ? true : false;
type Equal<A, B> = Extends<A, B> extends true ? Extends<B, A> : false;

type _ToolLibraryForward = Assert<Extends<Legacy.ToolLibrary, Contracts.ToolLibrary>>;
type _ToolLibraryBack = Assert<Extends<Contracts.ToolLibrary, Legacy.ToolLibrary>>;
type _PromptPreviewForward = Assert<Extends<Legacy.PromptPreview, Contracts.PromptPreview>>;
type _PromptPreviewBack = Assert<Extends<Contracts.PromptPreview, Legacy.PromptPreview>>;
type _Summary = Assert<Equal<Legacy.Summary, Contracts.Summary>>;
type _Snapshot = Assert<Equal<Legacy.Snapshot, Contracts.Snapshot>>;
type _ProjectInfo = Assert<Equal<Legacy.ProjectInfo, Contracts.ProjectInfo>>;
type _ProjectModule = Assert<Equal<Legacy.ProjectModule, Contracts.ProjectModule>>;
type _MemoryEntry = Assert<Equal<Legacy.MemoryEntry, Contracts.MemoryEntry>>;
type _Catalog = Assert<Equal<Legacy.Catalog, Contracts.Catalog>>;
type _Delivery = Assert<Equal<Legacy.DeliveryRepository, Contracts.DeliveryRepository>>;
type _Graph = Assert<Equal<Legacy.Graph, Contracts.Graph>>;
type _Agent = Assert<Equal<Legacy.AgentDefinition, Contracts.AgentDefinition>>;

const model = deepseek('fixture', 128000, 8000);

test('工具库与提示词预览的显式契约与实现双向一致', () => {
  const library: Contracts.ToolLibrary = toolLibrary();
  const legacy: Legacy.ToolLibrary = library;
  assert.equal(legacy, library);
  assert.deepEqual(Object.keys(library).sort(), ['basePrompt', 'groups', 'tools']);
  assert.ok(library.basePrompt.length > 0);
  assert.ok(library.groups.length > 0);
  assert.ok(library.tools.length > 0);
  const groups = new Set(library.groups.map(({ id }) => id));
  for (const tool of library.tools) {
    assert.ok(groups.has(tool.group));
    assert.equal(tool.id, tool.group + '/' + tool.name);
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.activation.length > 0);
    assert.equal(typeof tool.parameters, 'object');
  }
  for (const name of builtins)
    assert.ok(library.tools.some((tool) => tool.name === name), `工具目录缺少默认授权工具 ${name}`);

  const definition: Contracts.AgentDefinition = {
    name: '预览样例',
    systemPrompt: '请阅读后回答。',
    tools: ['read_file'],
  };
  const preview: Contracts.PromptPreview = promptPreview({ definition }, () => ({
    definition,
    model,
  }));
  const legacyPreview: Legacy.PromptPreview = preview;
  assert.equal(legacyPreview, preview);
  assert.deepEqual(Object.keys(preview).sort(), ['environment', 'sections', 'system', 'tools', 'warnings']);
  assert.equal(preview.tools[0].name, 'read_file');
  assert.ok(preview.system.includes('请阅读后回答。'));
  assert.deepEqual(preview.warnings, []);
});

test('记忆授权影响提示词预览的环境与工具', () => {
  const definition: Contracts.AgentDefinition = {
    name: '记忆样例',
    systemPrompt: '使用记忆。',
  };
  const graph: Contracts.Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: {} } },
      { id: 'pool', type: 'memory', config: { name: '示例池', maxEntries: 20, maxChars: 5000 } },
      { id: 'agent', type: 'agent', config: { definition } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'control', from: 'in', to: 'agent' },
      { kind: 'control', from: 'agent', to: 'out' },
      { kind: 'memory', from: ['pool', 'read'], to: ['agent', 'memory'] },
    ],
  };
  const preview = promptPreview({ definition, graph, nodeId: 'agent' }, () => ({ definition, model }));
  assert.ok(preview.tools.some(({ name }) => name === 'memory_read'));
  assert.equal(preview.environment.length, 1);
  assert.ok(preview.environment[0].includes('示例池'));
});

test('原入口保留格式常量的值导出', () => {
  assert.equal(PROJECT_FORMAT, 'weave.project/1');
  assert.equal(RESOURCE_FORMAT, 'weave.resource/1');
  assert.equal(RUN_FORMAT, 'weave.run/1');
  assert.equal(LOCAL_FORMAT, 'weave.local/1');
  assert.equal((legacyPublic as Record<string, unknown>).PROJECT_FORMAT, PROJECT_FORMAT);
  assert.equal((legacyPublic as Record<string, unknown>).LOCAL_FORMAT, LOCAL_FORMAT);
});
