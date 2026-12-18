import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PHASE_TRIGGER_PACKAGES,
  analyzeWorkspace,
  formatCycle,
  formatCycleList,
  formatViolation,
  type DependencyGraph,
  type Phase,
  type Violation,
  type WorkspaceAnalysis,
} from '../fixtures/package-boundaries/checker';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FIXTURE_ROOT = fileURLToPath(new URL('../fixtures/package-boundaries', import.meta.url));

function copyFixture(source: string, target: string): void {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    if (entry.isDirectory()) {
      copyFixture(from, join(target, entry.name));
      continue;
    }
    // 错误样例以 .ts.txt 存放，复制到临时目录后才恢复为 .ts，避免进入 tsc 编译路径。
    const name = entry.name.endsWith('.ts.txt') ? entry.name.slice(0, -'.txt'.length) : entry.name;
    copyFileSync(from, join(target, name));
  }
}

function materialize(t: TestContext, fixture: string): string {
  const root = mkdtempSync(join(tmpdir(), 'weave boundaries '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyFixture(join(FIXTURE_ROOT, fixture), root);
  return root;
}

function hasEdge(graph: DependencyGraph, from: string, to: string): boolean {
  return graph.edges.some((edge) => edge.from === from && edge.to === to);
}

function issueSummary(analysis: WorkspaceAnalysis): string {
  return analysis.violations.map(formatViolation).join('\n') || '(none)';
}

interface IssueFingerprint {
  code: string;
  package: string;
  file: string;
  line: number;
  target: string;
  kind: string;
}

function fingerprint(violation: Violation): IssueFingerprint {
  return {
    code: violation.code,
    package: violation.package ?? '',
    file: violation.file ?? '',
    line: violation.line ?? 0,
    target: violation.target ?? '',
    kind: violation.kind ?? '',
  };
}

test('基线：包边界与依赖清单通过，值图和含类型图均无环', () => {
  const baseline = analyzeWorkspace(REPO_ROOT);
  assert.deepEqual(
    baseline.violations,
    [],
    '存在包边界问题：\n' + issueSummary(baseline),
  );
  assert.deepEqual(baseline.cycles, { value: [], type: [] }, '依赖图出现环：\n' + formatCycleList([...baseline.cycles.value, ...baseline.cycles.type]));

  // 规则在新包出现时自动开启：当前工作区已建立 @weave/contracts，P1 自动生效；P0 基线阶段则保持关闭。
  for (const [phase, packageName] of Object.entries(PHASE_TRIGGER_PACKAGES) as [Phase, string][]) {
    if (baseline.packageByName.has(packageName)) {
      assert.ok(baseline.activePhases.includes(phase), `存在 ${packageName} 时 ${phase} 规则应自动开启`);
    }
  }

  // 结构约束：图的节点来自已发现的工作区包，值依赖图是含类型依赖图的子集。
  assert.deepEqual(
    baseline.graphs.value.nodes,
    baseline.packages.map((pkg) => pkg.name).sort(),
  );
  assert.deepEqual(baseline.graphs.type.nodes, baseline.graphs.value.nodes);
  for (const graph of [baseline.graphs.value, baseline.graphs.type]) {
    for (const edge of graph.edges) {
      assert.ok(graph.nodes.includes(edge.from), `未知的依赖起点：${edge.from}`);
      assert.ok(graph.nodes.includes(edge.to), `未知的依赖终点：${edge.to}`);
      assert.ok(edge.refs.length > 0, `${edge.from} -> ${edge.to} 缺少文件位置`);
    }
  }
  const valuePairs = new Set(
    baseline.graphs.value.edges.map((edge) => `${edge.from} -> ${edge.to}`),
  );
  const typePairs = new Set(baseline.graphs.type.edges.map((edge) => `${edge.from} -> ${edge.to}`));
  for (const pair of valuePairs) {
    assert.ok(typePairs.has(pair), `值依赖 ${pair} 未出现在含类型依赖图中`);
  }
  assert.ok(baseline.stats.productionFiles > 0, '未解析到生产源码');
  assert.ok(baseline.stats.packageTestFiles > 0, '未解析到包内测试');
  assert.ok(baseline.stats.sharedTestFiles > 0, '未解析到根 tests 源码');
});

test('自测：export ... from 环取最短路径，仅类型反向引用只出现在含类型图', (t) => {
  const root = materialize(t, 'cycle-workspace');
  const analysis = analyzeWorkspace(root);
  assert.deepEqual(analysis.violations, [], '样例出现非预期问题：\n' + issueSummary(analysis));
  assert.deepEqual(analysis.activePhases, []);

  // 值依赖图只看到值边：cycle-a -> cycle-b -> cycle-a，且选择 2 条边的最短环，而非 3 条边的长环。
  assert.deepEqual(
    analysis.cycles.value.map((cycle) => cycle.path),
    [['@weave/cycle-a', '@weave/cycle-b', '@weave/cycle-a']],
  );
  // type-b 仅类型引用 type-a：值图不成环，含类型图多出 type-a <-> type-b 的环。
  assert.equal(hasEdge(analysis.graphs.value, '@weave/type-a', '@weave/type-b'), true);
  assert.equal(hasEdge(analysis.graphs.value, '@weave/type-b', '@weave/type-a'), false);
  assert.equal(hasEdge(analysis.graphs.type, '@weave/type-b', '@weave/type-a'), true);
  assert.deepEqual(
    analysis.cycles.type.map((cycle) => cycle.path),
    [
      ['@weave/cycle-a', '@weave/cycle-b', '@weave/cycle-a'],
      ['@weave/type-a', '@weave/type-b', '@weave/type-a'],
    ],
  );

  const valueCycle = analysis.cycles.value[0];
  assert.deepEqual(
    valueCycle.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      file: edge.file,
      line: edge.line,
      kind: edge.kind,
    })),
    [
      {
        from: '@weave/cycle-a',
        to: '@weave/cycle-b',
        file: 'packages/cycle-a/src/index.ts',
        line: 2,
        kind: 'value',
      },
      {
        from: '@weave/cycle-b',
        to: '@weave/cycle-a',
        file: 'packages/cycle-b/src/index.ts',
        line: 2,
        kind: 'value',
      },
    ],
  );
  const rendered = formatCycle(valueCycle);
  assert.match(rendered, /@weave\/cycle-a -> @weave\/cycle-b -> @weave\/cycle-a/);
  assert.match(rendered, /packages\/cycle-a\/src\/index\.ts:2/);
  assert.match(rendered, /packages\/cycle-b\/src\/index\.ts:2/);

  const typeCycle = analysis.cycles.type.find((cycle) => cycle.path[0] === '@weave/type-a')!;
  const reverseEdge = typeCycle.edges.find((edge) => edge.from === '@weave/type-b')!;
  assert.equal(reverseEdge.kind, 'type');
  assert.equal(reverseEdge.file, 'packages/type-b/src/index.ts');
  assert.equal(reverseEdge.line, 2);
});

test('自测：跨包相对路径、未声明依赖、未使用旧依赖与未声明入口均被识别', (t) => {
  const root = materialize(t, 'bad-workspace');
  const analysis = analyzeWorkspace(root);
  assert.deepEqual(analysis.activePhases, []);
  assert.deepEqual(analysis.cycles, { value: [], type: [] }, '样例本身不应含环');

  assert.deepEqual(
    analysis.violations.map(fingerprint),
    [
      {
        code: 'relative-cross-package-import',
        package: '@weave/alpha',
        file: 'packages/alpha/src/index.ts',
        line: 2,
        target: '@weave/beta',
        kind: 'value',
      },
      {
        code: 'undeclared-dependency',
        package: '@weave/gamma',
        file: 'packages/gamma/src/index.ts',
        line: 2,
        target: '@weave/delta',
        kind: 'value',
      },
      {
        code: 'undeclared-dependency',
        package: '@weave/owner',
        file: 'packages/owner/tests/owner.test.ts',
        line: 2,
        target: '@weave/beta',
        kind: 'value',
      },
      {
        code: 'undeclared-export',
        package: '@weave/entry',
        file: 'packages/entry/src/index.ts',
        line: 2,
        target: '@weave/delta',
        kind: 'value',
      },
      {
        code: 'unused-dependency',
        package: '@weave/epsilon',
        file: 'packages/epsilon/package.json',
        line: 0,
        target: '@weave/zeta',
        kind: '',
      },
    ],
    '样例问题清单不符：\n' + issueSummary(analysis),
  );

  // 相对路径仍进入依赖图，但标记 viaRelative，便于在环里定位这种绕过方式。
  const relativeEdge = analysis.graphs.value.edges.find(
    (edge) => edge.from === '@weave/alpha' && edge.to === '@weave/beta',
  );
  assert.ok(relativeEdge, '跨包相对导入未进入值依赖图');
  assert.equal(relativeEdge.refs[0].viaRelative, true);
  assert.equal(relativeEdge.refs[0].line, 2);

  // 包内测试的引用也进入图，并标记 scope=package-test。
  const testEdge = analysis.graphs.value.edges.find(
    (edge) => edge.from === '@weave/owner' && edge.to === '@weave/beta',
  );
  assert.ok(testEdge, '包内测试引用未进入值依赖图');
  assert.equal(testEdge.refs[0].scope, 'package-test');

  // 字符串字面量动态导入按值依赖处理。
  const dynamicEdge = analysis.graphs.value.edges.find(
    (edge) => edge.from === '@weave/dynamic' && edge.to === '@weave/zeta',
  );
  assert.ok(dynamicEdge, '字符串字面量动态导入未进入值依赖图');
  assert.equal(dynamicEdge.refs[0].line, 3);
});

test('自测：P1–P5 规则随新包自动开启，仅类型反向引用同样被拦截', (t) => {
  const root = materialize(t, 'stage-workspace');
  const analysis = analyzeWorkspace(root);
  assert.deepEqual(analysis.detectedPhases, ['P1', 'P2', 'P3', 'P4', 'P5']);
  assert.deepEqual(analysis.activePhases, ['P1', 'P2', 'P3', 'P4', 'P5']);

  assert.deepEqual(
    analysis.violations.map(fingerprint),
    [
      {
        code: 'P1-contracts-non-bottom-dependency',
        package: '@weave/contracts',
        file: 'packages/contracts/src/index.ts',
        line: 4,
        target: '@weave/core',
        kind: 'type',
      },
      {
        code: 'P1-contracts-value-import',
        package: '@weave/contracts',
        file: 'packages/contracts/src/index.ts',
        line: 3,
        target: '@weave/tool',
        kind: 'value',
      },
      {
        code: 'P2-projects-forbidden-dependency',
        package: '@weave/projects',
        file: 'packages/projects/src/index.ts',
        line: 2,
        target: '@weave/core',
        kind: 'type',
      },
      {
        code: 'P2-projects-forbidden-dependency',
        package: '@weave/projects',
        file: 'packages/projects/src/index.ts',
        line: 3,
        target: '@weave/runtime',
        kind: 'type',
      },
      {
        code: 'P2-projects-forbidden-dependency',
        package: '@weave/projects',
        file: 'packages/projects/src/index.ts',
        line: 4,
        target: '@weave/http',
        kind: 'type',
      },
      {
        code: 'P3-core-express-dependency',
        package: '@weave/core',
        file: 'packages/core/package.json',
        line: 0,
        target: 'express',
        kind: '',
      },
      {
        code: 'P3-core-forbidden-import',
        package: '@weave/core',
        file: 'packages/core/src/index.ts',
        line: 2,
        target: 'express',
        kind: 'value',
      },
      {
        code: 'P3-core-forbidden-import',
        package: '@weave/core',
        file: 'packages/core/src/index.ts',
        line: 3,
        target: '@weave/http',
        kind: 'value',
      },
      {
        code: 'P3-http-forbidden-dependency',
        package: '@weave/http',
        file: 'packages/http/src/index.ts',
        line: 6,
        target: '@weave/dao',
        kind: 'type',
      },
      {
        code: 'P3-http-forbidden-dependency',
        package: '@weave/http',
        file: 'packages/http/src/index.ts',
        line: 7,
        target: '@weave/runtime',
        kind: 'type',
      },
      {
        code: 'P3-http-forbidden-symbol',
        package: '@weave/http',
        file: 'packages/http/src/index.ts',
        line: 4,
        target: '@weave/core',
        kind: 'type',
      },
      {
        code: 'P3-http-forbidden-symbol',
        package: '@weave/http',
        file: 'packages/http/src/index.ts',
        line: 5,
        target: '@weave/core',
        kind: 'type',
      },
      {
        code: 'P4-runtime-forbidden-dependency',
        package: '@weave/runtime',
        file: 'packages/runtime/src/index.ts',
        line: 2,
        target: '@weave/core',
        kind: 'type',
      },
      {
        code: 'P4-runtime-forbidden-dependency',
        package: '@weave/runtime',
        file: 'packages/runtime/src/index.ts',
        line: 3,
        target: '@weave/projects',
        kind: 'type',
      },
      {
        code: 'P4-runtime-forbidden-dependency',
        package: '@weave/runtime',
        file: 'packages/runtime/src/index.ts',
        line: 4,
        target: '@weave/http',
        kind: 'type',
      },
      {
        code: 'P4-runtime-forbidden-dependency',
        package: '@weave/runtime',
        file: 'packages/runtime/src/index.ts',
        line: 5,
        target: '@weave/dao',
        kind: 'type',
      },
      {
        code: 'P5-delivery-forbidden-dependency',
        package: '@weave/delivery',
        file: 'packages/delivery/src/index.ts',
        line: 2,
        target: '@weave/core',
        kind: 'type',
      },
      {
        code: 'P5-delivery-forbidden-dependency',
        package: '@weave/delivery',
        file: 'packages/delivery/src/index.ts',
        line: 3,
        target: '@weave/projects',
        kind: 'type',
      },
      {
        code: 'P5-delivery-forbidden-dependency',
        package: '@weave/delivery',
        file: 'packages/delivery/src/index.ts',
        line: 4,
        target: '@weave/runtime',
        kind: 'type',
      },
    ],
    '阶段规则问题清单不符：\n' + issueSummary(analysis),
  );

  // 允许的引用不产生问题：Contracts 类型引用 Workflow、Projects 引用 Workflow/DAO、
  // HTTP 类型引用 Service 与 Express、Runtime 引用 Workflow/Contracts、Delivery 引用 DAO/Workflow。
  const allowedFiles = [
    'packages/contracts/src/index.ts',
    'packages/core/package.json',
    'packages/core/src/index.ts',
    'packages/projects/src/index.ts',
    'packages/http/src/index.ts',
    'packages/runtime/src/index.ts',
    'packages/delivery/src/index.ts',
  ];
  assert.ok(analysis.violations.every((violation) => allowedFiles.includes(violation.file ?? '')));
});

test('自测：显式阶段表可只开启指定阶段规则', (t) => {
  const root = materialize(t, 'stage-workspace');
  const analysis = analyzeWorkspace(root, { phases: ['P2'] as readonly Phase[] });
  assert.deepEqual(analysis.detectedPhases, ['P1', 'P2', 'P3', 'P4', 'P5']);
  assert.deepEqual(analysis.activePhases, ['P2']);
  assert.deepEqual(
    analysis.violations.map((violation) => ({
      code: violation.code,
      package: violation.package,
      line: violation.line,
    })),
    [
      { code: 'P2-projects-forbidden-dependency', package: '@weave/projects', line: 2 },
      { code: 'P2-projects-forbidden-dependency', package: '@weave/projects', line: 3 },
      { code: 'P2-projects-forbidden-dependency', package: '@weave/projects', line: 4 },
    ],
  );
});

test('P4 将 Runtime 宿主子路径限制在 Core 和 Runtime，包括类型查询与转发', (t) => {
  const root = materialize(t, 'stage-workspace');
  const sample = [
    "import { Runtime } from '@weave/runtime/host';",
    "import type { Job } from '@weave/runtime/host';",
    "type State = import('@weave/runtime/host').Job;",
    "export type { Job as StateView } from '@weave/runtime/host';",
    "export * from '@weave/runtime/host';",
    "const host = import('@weave/runtime/host');",
  ].join('\n');
  for (const pkg of ['tool', 'core', 'runtime'])
    writeFileSync(join(root, 'packages', pkg, 'src', 'probe.ts'), sample);
  const errors = analyzeWorkspace(root).violations.filter((v) => v.code === 'P4-runtime-host-restricted');
  assert.deepEqual(
    errors.map((v) => [v.package, v.line]),
    [1, 2, 3, 4, 5, 6].map((line) => ['@weave/tool', line]),
  );
});
