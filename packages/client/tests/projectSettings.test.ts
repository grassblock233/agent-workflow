import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  Catalog,
  ProjectInfo,
  TemplateUpgradePreview,
  TemplateUpgradeResource,
} from '@weave/contracts';
import ProjectSettings, { TemplateUpgradeReport } from '../src/library/ProjectSettings';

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

test('工程设置展示模板升级入口、当前版本与目标版本提示', () => {
  const withTemplate = {
    ...project(),
    template: { id: 'requirement-analysis', name: '需求分析', version: 1 },
  };
  const html = renderToStaticMarkup(
    createElement(ProjectSettings, {
      projectId: 'project-1',
      project: withTemplate,
      catalog: catalog(),
      tools: ['read_file'],
      onProjectUpdate: () => undefined,
      onReloadProject: async () => withTemplate,
      onReloadResources: async () => undefined,
      onOpenPage: () => undefined,
    }),
  );
  assert.match(html, /模板升级/);
  assert.match(html, /比较工程副本/);
  assert.match(html, /需求分析/);
  assert.match(html, /requirement-analysis/);
  assert.match(html, /当前版本/);
  assert.match(html, /v1/);
  assert.match(html, /目标版本/);
  assert.match(html, /点击“检查升级”获取/);
  assert.match(html, /检查升级/);

  const withoutTemplate = renderToStaticMarkup(
    createElement(ProjectSettings, {
      projectId: 'project-1',
      project: project(),
      catalog: catalog(),
      tools: ['read_file'],
      onProjectUpdate: () => undefined,
      onReloadProject: async () => project(),
      onReloadResources: async () => undefined,
      onOpenPage: () => undefined,
    }),
  );
  assert.match(withoutTemplate, /未使用模板/);
  assert.doesNotMatch(withoutTemplate, /检查升级/);
});

function upgradeResource(overrides: Partial<TemplateUpgradeResource>): TemplateUpgradeResource {
  return {
    kind: 'agent',
    id: 'analyst',
    name: '需求主持人',
    status: 'upgradeable',
    currentVersion: 1,
    upgradeableFields: [],
    customFields: [],
    fields: [],
    ...overrides,
  };
}

function upgradePreview(overrides: Partial<TemplateUpgradePreview> = {}): TemplateUpgradePreview {
  return {
    projectId: 'project-1',
    templateId: 'requirement-analysis',
    templateName: '需求分析',
    fromVersion: 1,
    toVersion: 2,
    outdated: true,
    state: 'upgrade-available',
    legacyAvailable: true,
    canApply: true,
    resources: [],
    skipped: [],
    summary: { upgradeable: 0, custom: 0, current: 0, fields: 0 },
    ...overrides,
  };
}

test('模板升级预览展示可升级字段、自定义保留与缺失/额外资源提示', () => {
  const preview = upgradePreview({
    resources: [
      upgradeResource({
        upgradeableFields: ['systemPrompt'],
        fields: [
          {
            field: 'systemPrompt',
            status: 'upgradeable',
            before: '旧提示',
            after: '新提示',
          },
        ],
      }),
      upgradeResource({
        kind: 'workflow',
        id: 'requirement-analysis',
        name: '需求分析',
        status: 'upgradeable',
        upgradeableFields: ['name'],
        customFields: ['layout'],
        fields: [
          { field: 'name', status: 'upgradeable', before: '旧流程', after: '新流程' },
          {
            field: 'layout',
            status: 'custom',
            before: { start: { x: 0, y: 0 } },
            after: undefined,
          },
        ],
      }),
    ],
    skipped: [
      { kind: 'agent', id: 'designer', reason: 'missing' },
      { kind: 'agent', id: 'custom-role', reason: 'extra' },
    ],
    summary: { upgradeable: 2, custom: 1, current: 0, fields: 3 },
  });
  const html = renderToStaticMarkup(
    createElement(TemplateUpgradeReport, { preview, applying: false, onApply: () => undefined }),
  );
  assert.match(html, /确认应用升级/);
  assert.match(html, /自定义内容将保留/);
  assert.match(html, /systemPrompt/);
  assert.match(html, /自定义保留/);
  assert.match(html, /角色/);
  assert.match(html, /工作流/);
  assert.match(html, /已删除的模板资源不会被恢复/);
  assert.match(html, /designer/);
  assert.match(html, /工程额外资源不会被改动或删除/);
  assert.match(html, /custom-role/);
  assert.match(html, /查看原值与当前模板值/);
  assert.match(html, /查看自定义值与当前模板值/);
});

test('模板升级预览：已是最新与不可用状态只读展示', () => {
  const current = upgradePreview({
    state: 'current',
    outdated: false,
    canApply: false,
    fromVersion: 2,
    toVersion: 2,
    resources: [],
    message: '工程模板已是最新版本（v2）。',
  });
  const currentHtml = renderToStaticMarkup(
    createElement(TemplateUpgradeReport, { preview: current, applying: false, onApply: () => undefined }),
  );
  assert.match(currentHtml, /已是最新版本/);
  assert.doesNotMatch(currentHtml, /确认应用升级/);

  const unavailable = upgradePreview({
    state: 'unavailable',
    canApply: false,
    legacyAvailable: false,
    reason: 'LEGACY_SNAPSHOT_UNAVAILABLE',
    message: '缺少旧模板快照，无法确认差异来源。',
    resources: [
      upgradeResource({
        status: 'custom',
        customFields: ['systemPrompt'],
        fields: [
          { field: 'systemPrompt', status: 'custom', before: '自定义', after: '模板值' },
        ],
      }),
    ],
    summary: { upgradeable: 0, custom: 1, current: 0, fields: 1 },
  });
  const unavailableHtml = renderToStaticMarkup(
    createElement(TemplateUpgradeReport, {
      preview: unavailable,
      applying: false,
      onApply: () => undefined,
    }),
  );
  assert.match(unavailableHtml, /缺少旧模板快照/);
  assert.match(unavailableHtml, /自定义内容将保留/);
  assert.doesNotMatch(unavailableHtml, /确认应用升级/);
});
