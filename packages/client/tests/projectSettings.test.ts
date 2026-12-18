import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Catalog, ProjectInfo } from '@weave/contracts';
import ProjectSettings from '../src/library/ProjectSettings';

const project = (): ProjectInfo =>
  ({
    id: 'project-1',
    name: '工程',
    path: '/tmp/project-1',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    handoffs: [],
    workflows: [],
    agents: [],
    modules: [],
    contexts: [],
    runs: [],
    missing: [],
    workspaceVersion: 2,
  }) as ProjectInfo;

const catalog = (): Catalog =>
  ({
    providers: [],
    models: [],
    workspaces: [
      {
        id: 'project-1',
        version: 3,
        value: {
          name: '工程',
          path: '/tmp/project-1',
          write: false,
          grants: {
            read_file: 'allow',
            glob: 'allow',
            grep: 'allow',
            write_file: 'deny',
            apply_patch: 'deny',
            shell: 'ask',
            shell_stop: 'allow',
            ask_user: 'allow',
          },
        },
      },
    ],
    'agent-templates': [],
    workflows: [],
  }) as unknown as Catalog;

test('工程设置展示工作区工具授权与只读开关', () => {
  const html = renderToStaticMarkup(
    createElement(ProjectSettings, {
      projectId: 'project-1',
      project: project(),
      catalog: catalog(),
      tools: ['read_file', 'write_file', 'shell'],
      onProjectUpdate: () => undefined,
      onReloadProject: async () => project(),
      onReloadResources: async () => undefined,
      onOpenPage: () => undefined,
    }),
  );
  assert.match(html, /工具与授权/);
  assert.match(html, /工具授权：read_file/);
  assert.match(html, /工具授权：write_file/);
  assert.match(html, /工具授权：shell/);
  assert.match(html, /允许文件写入/);
  assert.doesNotMatch(html, /附加目录/);
  assert.match(html, /保存授权/);
  assert.match(html, /Shell 直接在本机运行/);
  assert.match(html, /迁移工程目录/);
  assert.doesNotMatch(html, /在文件管理器中显示/);
});
