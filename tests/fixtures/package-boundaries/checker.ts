import ts from 'typescript';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/**
 * 包边界检查器。只读工作区源码与 package.json，不执行被检查的代码。
 * 生产源码（packages/ apps/ 的 src）与包内测试都参与检查；tests/fixtures/ 的子目录是夹具数据，
 * 顶层 tests/fixtures/*.ts 是共享测试辅助代码。错误样例以 .ts.txt 存放，由测试复制到临时目录。
 */

export type Phase = 'P1' | 'P2' | 'P3' | 'P4' | 'P5';
export type ImportKind = 'value' | 'type';
export type SourceRole = 'production' | 'package-test' | 'shared-test';
export type EdgeScope = 'production' | 'package-test';

const PHASES: readonly Phase[] = ['P1', 'P2', 'P3', 'P4', 'P5'];
/** 各阶段规则在对应新包出现时自动开启；也可用 AnalysisOptions.phases 显式覆盖。 */
export const PHASE_TRIGGER_PACKAGES: Record<Phase, string> = {
  P1: '@weave/contracts',
  P2: '@weave/projects',
  P3: '@weave/http',
  P4: '@weave/runtime',
  P5: '@weave/delivery',
};

/** P1 允许 Contracts 引用的底层类型包，见 05-p1-contracts.md §5.2；system-prompt 提供提示词段类型。 */
export const CONTRACTS_BOTTOM_LAYER_PACKAGES: readonly string[] = [
  '@weave/workflow',
  '@weave/agent-node',
  '@weave/system-prompt',
  '@weave/tool',
  '@weave/llm-api',
];

const P2_PROJECTS_FORBIDDEN = ['@weave/core', '@weave/http', '@weave/runtime'];
const P3_HTTP_FORBIDDEN = ['@weave/dao', '@weave/runtime'];
const P3_HTTP_FORBIDDEN_SYMBOLS = ['Job', 'Runtime'];
const P4_RUNTIME_FORBIDDEN = ['@weave/core', '@weave/projects', '@weave/http', '@weave/dao'];
const P5_DELIVERY_FORBIDDEN = ['@weave/core', '@weave/projects', '@weave/runtime'];
const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.js'];
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);

interface PackageManifest {
  name: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface ImportRef {
  specifier: string;
  line: number;
  kind: ImportKind;
  dynamic: boolean;
  names: string[];
}

export interface SourceFileInfo {
  path: string;
  rel: string;
  role: SourceRole;
  owner: string | null;
  imports: ImportRef[];
}

export interface WorkspacePackage {
  name: string;
  dir: string;
  relDir: string;
  manifest: PackageManifest;
  exportEntries: Map<string, string>;
  productionFiles: SourceFileInfo[];
  testFiles: SourceFileInfo[];
}

export interface EdgeRef {
  file: string;
  line: number;
  kind: ImportKind;
  specifier: string;
  viaRelative: boolean;
  scope: EdgeScope;
}

export interface PackageEdge {
  from: string;
  to: string;
  refs: EdgeRef[];
}

export interface DependencyGraph {
  nodes: string[];
  edges: PackageEdge[];
  outgoing: Map<string, PackageEdge[]>;
}

export interface CycleEdge {
  from: string;
  to: string;
  file: string;
  line: number;
  kind: ImportKind;
  specifier: string;
}

export interface Cycle {
  path: string[];
  edges: CycleEdge[];
}

export interface Violation {
  code: string;
  message: string;
  package?: string;
  target?: string;
  file?: string;
  line?: number;
  specifier?: string;
  kind?: ImportKind;
}

export interface AnalysisOptions {
  /** 显式阶段表；省略时按新包是否出现自动开启。 */
  phases?: readonly Phase[];
  contractsBottomLayerPackages?: readonly string[];
}

export interface WorkspaceAnalysis {
  root: string;
  packages: WorkspacePackage[];
  packageByName: Map<string, WorkspacePackage>;
  sourceFiles: SourceFileInfo[];
  graphs: { value: DependencyGraph; type: DependencyGraph };
  cycles: { value: Cycle[]; type: Cycle[] };
  violations: Violation[];
  detectedPhases: Phase[];
  activePhases: Phase[];
  stats: {
    productionFiles: number;
    packageTestFiles: number;
    sharedTestFiles: number;
    imports: number;
  };
}

interface ResolvedRef {
  file: SourceFileInfo;
  ref: ImportRef;
  target: string | null;
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}

function isSourceFileName(name: string): boolean {
  return SOURCE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

function walkSourceFiles(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      files.push(...walkSourceFiles(join(dir, entry.name)));
    } else if (isSourceFileName(entry.name)) {
      files.push(join(dir, entry.name));
    }
  }
  return files;
}

/**
 * 根 tests/ 下的源码。tests/fixtures/ 的直接文件是共享夹具代码，其子目录是夹具数据（含错误样例），
 * 不进入检查，避免样例中的错误导入被当作项目源码。
 */
function walkSharedTestFiles(root: string): string[] {
  const testsDir = join(root, 'tests');
  if (!existsSync(testsDir)) return [];
  const fixturesDir = join(testsDir, 'fixtures');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (dir === fixturesDir) continue;
        walk(path);
      } else if (isSourceFileName(entry.name)) {
        files.push(path);
      }
    }
  };
  walk(testsDir);
  return files;
}

function discoverWorkspaceDirs(root: string): string[] {
  const manifestPath = join(root, 'package.json');
  if (!existsSync(manifestPath)) throw Error('未找到根 package.json：' + root);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    workspaces?: string[] | { packages?: string[] };
  };
  const patterns = Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : (manifest.workspaces?.packages ?? ['packages/*', 'apps/*']);
  const dirs = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.endsWith('/*')) {
      const parent = join(root, pattern.slice(0, -2));
      if (!existsSync(parent) || !statSync(parent).isDirectory()) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(parent, entry.name);
        if (existsSync(join(dir, 'package.json'))) dirs.add(dir);
      }
    } else if (existsSync(join(root, pattern, 'package.json'))) {
      dirs.add(join(root, pattern));
    }
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

function readExportEntries(exportsField: unknown): Map<string, string> {
  const entries = new Map<string, string>();
  if (typeof exportsField === 'string') {
    entries.set('.', exportsField);
    return entries;
  }
  if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    return entries;
  }
  const object = exportsField as Record<string, unknown>;
  const keys = Object.keys(object);
  if (keys.length === 0) return entries;
  if (keys.some((key) => key.startsWith('.'))) {
    for (const key of keys) {
      if (!key.startsWith('.')) continue;
      const value = object[key];
      entries.set(key, typeof value === 'string' ? value : '');
    }
  } else {
    entries.set('.', '');
  }
  return entries;
}

function parseSourceFile(
  path: string,
  root: string,
  role: SourceRole,
  owner: string | null,
): SourceFileInfo {
  const text = readFileSync(path, 'utf8');
  const scriptKind = path.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : path.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : /\.(mjs|js)$/.test(path)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind);
  const declarationFile = path.endsWith('.d.ts');
  const imports: ImportRef[] = [];
  const lineOf = (node: ts.Node): number =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const originalNames = (
    elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[],
  ): string[] => elements.map((element) => (element.propertyName ?? element.name).text);

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let typeOnly = declarationFile;
      if (clause) {
        if (clause.isTypeOnly) {
          typeOnly = true;
        } else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((element) => element.isTypeOnly)
        ) {
          typeOnly = true;
        }
      }
      const names: string[] = [];
      if (clause) {
        if (clause.name) names.push('default');
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          names.push(...originalNames(clause.namedBindings.elements));
        }
      }
      imports.push({
        specifier: node.moduleSpecifier.text,
        line: lineOf(node),
        kind: typeOnly ? 'type' : 'value',
        dynamic: false,
        names,
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      let typeOnly = declarationFile || node.isTypeOnly;
      if (
        !typeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((element) => element.isTypeOnly)
      ) {
        typeOnly = true;
      }
      const names: string[] = [];
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        names.push(...originalNames(node.exportClause.elements));
      }
      imports.push({
        specifier: node.moduleSpecifier.text,
        line: lineOf(node),
        kind: typeOnly ? 'type' : 'value',
        dynamic: false,
        names,
      });
    } else if (ts.isImportTypeNode(node)) {
      if (
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        const names: string[] = [];
        if (node.qualifier) names.push(node.qualifier.getText(sourceFile).split('.')[0]);
        imports.push({
          specifier: node.argument.literal.text,
          line: lineOf(node),
          kind: 'type',
          dynamic: false,
          names,
        });
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      const first = node.arguments[0];
      if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
        imports.push({
          specifier: first.text,
          line: lineOf(node),
          kind: 'value',
          dynamic: true,
          names: [],
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return {
    path,
    rel: toPosix(relative(root, path)),
    role,
    owner,
    imports,
  };
}

function readPackage(dir: string, root: string): WorkspacePackage {
  const manifestPath = join(dir, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest;
  if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
    throw Error('package.json 缺少 name：' + manifestPath);
  }
  return {
    name: manifest.name,
    dir,
    relDir: toPosix(relative(root, dir)),
    manifest,
    exportEntries: readExportEntries(manifest.exports),
    productionFiles: walkSourceFiles(join(dir, 'src')).map((path) =>
      parseSourceFile(path, root, 'production', manifest.name),
    ),
    testFiles: walkSourceFiles(join(dir, 'tests')).map((path) =>
      parseSourceFile(path, root, 'package-test', manifest.name),
    ),
  };
}

function matchWorkspacePackage(
  specifier: string,
  packageNames: readonly string[],
): { name: string; entry: string } | null {
  for (const name of packageNames) {
    if (specifier === name) return { name, entry: '.' };
    if (specifier.startsWith(name + '/')) {
      return { name, entry: './' + specifier.slice(name.length + 1) };
    }
  }
  return null;
}

function packageOwningPath(
  path: string,
  packages: readonly WorkspacePackage[],
): WorkspacePackage | null {
  let owner: WorkspacePackage | null = null;
  for (const pkg of packages) {
    if (isInside(pkg.dir, path) && (!owner || pkg.dir.length > owner.dir.length)) owner = pkg;
  }
  return owner;
}

function isExpressSpecifier(specifier: string): boolean {
  return specifier === 'express' || specifier.startsWith('express/');
}

export function detectPhases(packageNames: Iterable<string>): Phase[] {
  const names = new Set(packageNames);
  return PHASES.filter((phase) => names.has(PHASE_TRIGGER_PACKAGES[phase]));
}

function addEdge(
  edges: Map<string, PackageEdge>,
  from: string,
  to: string,
  ref: EdgeRef,
): void {
  const key = from + '\u0000' + to;
  let edge = edges.get(key);
  if (!edge) {
    edge = { from, to, refs: [] };
    edges.set(key, edge);
  }
  edge.refs.push(ref);
}

function compareRefs(a: EdgeRef, b: EdgeRef): number {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.specifier.localeCompare(b.specifier) ||
    a.kind.localeCompare(b.kind)
  );
}

function finalizeGraph(nodes: readonly string[], edges: Map<string, PackageEdge>): DependencyGraph {
  const sortedNodes = [...nodes].sort((a, b) => a.localeCompare(b));
  const edgeList = [...edges.values()]
    .map((edge) => ({ ...edge, refs: [...edge.refs].sort(compareRefs) }))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const outgoing = new Map<string, PackageEdge[]>();
  for (const node of sortedNodes) outgoing.set(node, []);
  for (const edge of edgeList) outgoing.get(edge.from)?.push(edge);
  return { nodes: sortedNodes, edges: edgeList, outgoing };
}

function stronglyConnectedComponents(graph: DependencyGraph): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  const connect = (node: string): void => {
    indices.set(node, index);
    lowLinks.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);
    for (const edge of graph.outgoing.get(node) ?? []) {
      const next = edge.to;
      if (!indices.has(next)) {
        connect(next);
        lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(next)!));
      } else if (onStack.has(next)) {
        lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(next)!));
      }
    }
    if (lowLinks.get(node) === indices.get(node)) {
      const component: string[] = [];
      while (stack.length > 0) {
        const item = stack.pop()!;
        onStack.delete(item);
        component.push(item);
        if (item === node) break;
      }
      components.push(component);
    }
  };

  for (const node of graph.nodes) {
    if (!indices.has(node)) connect(node);
  }
  return components;
}

function normalizeCyclePath(path: readonly string[]): string[] {
  const nodes = path.slice(0, -1);
  if (nodes.length === 0) return [...path];
  let minIndex = 0;
  for (let index = 1; index < nodes.length; index += 1) {
    if (nodes[index] < nodes[minIndex]) minIndex = index;
  }
  const rotated = [...nodes.slice(minIndex), ...nodes.slice(0, minIndex)];
  return [...rotated, rotated[0]];
}

function makeCycle(path: string[], graph: DependencyGraph): Cycle {
  const edges: CycleEdge[] = [];
  for (let index = 0; index < path.length - 1; index += 1) {
    const edge = (graph.outgoing.get(path[index]) ?? []).find(
      (candidate) => candidate.to === path[index + 1],
    );
    if (!edge || edge.refs.length === 0) continue;
    const ref = [...edge.refs].sort(compareRefs)[0];
    edges.push({
      from: edge.from,
      to: edge.to,
      file: ref.file,
      line: ref.line,
      kind: ref.kind,
      specifier: ref.specifier,
    });
  }
  return { path, edges };
}

function shortestCycleInComponent(
  component: readonly string[],
  graph: DependencyGraph,
): Cycle | null {
  if (component.length === 1) {
    const only = component[0];
    const self = (graph.outgoing.get(only) ?? []).find((edge) => edge.to === only);
    return self ? makeCycle([only, only], graph) : null;
  }
  const allowed = new Set(component);
  let bestPath: string[] | null = null;
  let bestKey = '';
  for (const start of component) {
    const distance = new Map<string, number>([[start, 0]]);
    const parent = new Map<string, string>();
    const queue: string[] = [start];
    for (let head = 0; head < queue.length; head += 1) {
      const current = queue[head];
      for (const edge of graph.outgoing.get(current) ?? []) {
        const next = edge.to;
        if (!allowed.has(next) || next === start || distance.has(next)) continue;
        distance.set(next, distance.get(current)! + 1);
        parent.set(next, current);
        queue.push(next);
      }
    }
    for (const node of distance.keys()) {
      if (node === start) continue;
      const closing = (graph.outgoing.get(node) ?? []).find((edge) => edge.to === start);
      if (!closing) continue;
      const path = [node];
      let current = node;
      while (current !== start) {
        current = parent.get(current)!;
        path.push(current);
      }
      path.reverse();
      path.push(start);
      const normalized = normalizeCyclePath(path);
      const key = normalized.join('\u0000');
      if (
        bestPath === null ||
        normalized.length < bestPath.length ||
        (normalized.length === bestPath.length && key < bestKey)
      ) {
        bestPath = normalized;
        bestKey = key;
      }
    }
  }
  return bestPath ? makeCycle(bestPath, graph) : null;
}

/** 每个含环的强连通分量给出最短环；路径与文件位置用于直接定位。 */
export function findShortestCycles(graph: DependencyGraph): Cycle[] {
  const cycles: Cycle[] = [];
  for (const component of stronglyConnectedComponents(graph)) {
    const cycle = shortestCycleInComponent(component, graph);
    if (cycle) cycles.push(cycle);
  }
  return cycles.sort(
    (a, b) =>
      a.path.length - b.path.length ||
      a.path.join(' -> ').localeCompare(b.path.join(' -> ')),
  );
}

export function formatCycle(cycle: Cycle): string {
  const lines = [cycle.path.join(' -> ')];
  for (const edge of cycle.edges) {
    lines.push(
      `  ${edge.from} -> ${edge.to} (${edge.kind}, ${edge.file}:${edge.line}, ${edge.specifier})`,
    );
  }
  return lines.join('\n');
}

export function formatCycleList(cycles: readonly Cycle[]): string {
  return cycles.length === 0 ? '(none)' : cycles.map(formatCycle).join('\n');
}

export function formatViolation(violation: Violation): string {
  const location = violation.file
    ? violation.file + (violation.line ? ':' + violation.line : '')
    : violation.package ?? '';
  return `${violation.code}${location ? ' ' + location : ''}: ${violation.message}`;
}

function compareViolations(a: Violation, b: Violation): number {
  return (
    a.code.localeCompare(b.code) ||
    (a.file ?? '').localeCompare(b.file ?? '') ||
    (a.line ?? 0) - (b.line ?? 0) ||
    (a.package ?? '').localeCompare(b.package ?? '') ||
    (a.target ?? '').localeCompare(b.target ?? '') ||
    (a.specifier ?? '').localeCompare(b.specifier ?? '') ||
    a.message.localeCompare(b.message)
  );
}

export function analyzeWorkspace(rootInput: string, options: AnalysisOptions = {}): WorkspaceAnalysis {
  const root = resolve(rootInput);
  const packages = discoverWorkspaceDirs(root).map((dir) => readPackage(dir, root));
  packages.sort((a, b) => a.name.localeCompare(b.name));
  const packageByName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const packageNames = [...packageByName.keys()].sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );
  const sharedFiles = walkSharedTestFiles(root).map((path) =>
    parseSourceFile(path, root, 'shared-test', null),
  );
  const packageFiles = packages.flatMap((pkg) => [...pkg.productionFiles, ...pkg.testFiles]);
  const sourceFiles = [...packageFiles, ...sharedFiles];

  const detectedPhases = detectPhases(packageByName.keys());
  const activePhases = options.phases
    ? PHASES.filter((phase) => options.phases!.includes(phase))
    : detectedPhases;
  const active = new Set(activePhases);

  const rawViolations: Violation[] = [];
  const report = (violation: Violation): void => {
    rawViolations.push(violation);
  };
  const resolvedRefs: ResolvedRef[] = [];
  const valueEdges = new Map<string, PackageEdge>();
  const typeEdges = new Map<string, PackageEdge>();
  const usedDependencies = new Map<string, Set<string>>(
    packages.map((pkg) => [pkg.name, new Set<string>()]),
  );
  const fixturesDir = join(root, 'tests', 'fixtures');

  for (const file of sourceFiles) {
    for (const ref of file.imports) {
      let target: string | null = null;
      let targetPkg: WorkspacePackage | null = null;
      let viaRelative = false;

      if (ref.specifier.startsWith('@weave/')) {
        const matched = matchWorkspacePackage(ref.specifier, packageNames);
        if (!matched) {
          report({
            code: 'unknown-workspace-package',
            message: `未找到工作区包：${ref.specifier}`,
            package: file.owner ?? undefined,
            file: file.rel,
            line: ref.line,
            specifier: ref.specifier,
            kind: ref.kind,
          });
        } else {
          targetPkg = packageByName.get(matched.name) ?? null;
          if (!targetPkg) {
            report({
              code: 'unknown-workspace-package',
              message: `未找到工作区包：${ref.specifier}`,
              package: file.owner ?? undefined,
              file: file.rel,
              line: ref.line,
              specifier: ref.specifier,
              kind: ref.kind,
            });
          } else {
            target = targetPkg.name;
            if (!targetPkg.exportEntries.has(matched.entry)) {
              report({
                code: 'undeclared-export',
                message: `${ref.specifier} 不是 ${targetPkg.name} 在 package.json exports 中声明的公开入口（已声明：${[...targetPkg.exportEntries.keys()].join(', ') || '无'}）`,
                package: file.owner ?? undefined,
                target: targetPkg.name,
                file: file.rel,
                line: ref.line,
                specifier: ref.specifier,
                kind: ref.kind,
              });
            }
          }
        }
      } else if (ref.specifier.startsWith('.')) {
        viaRelative = true;
        const base = resolve(dirname(file.path), ref.specifier);
        const ownerPkg = packageOwningPath(base, packages);
        if (file.owner) {
          if (ownerPkg && ownerPkg.name !== file.owner) {
            target = ownerPkg.name;
            report({
              code: 'relative-cross-package-import',
              message: `相对导入 ${ref.specifier} 越出包根并进入另一个项目包 ${ownerPkg.name}`,
              package: file.owner,
              target: ownerPkg.name,
              file: file.rel,
              line: ref.line,
              specifier: ref.specifier,
              kind: ref.kind,
            });
          } else if (ownerPkg && ownerPkg.name === file.owner) {
            target = null;
          } else if (file.role === 'package-test' && isInside(fixturesDir, base)) {
            // 包内测试可复用根 tests/fixtures 下的共享测试夹具。
            target = null;
          } else {
            report({
              code: isInside(root, base)
                ? 'relative-escape-package'
                : 'relative-escape-repository',
              message: `相对导入 ${ref.specifier} 越出包根${isInside(root, base) ? '' : '或仓库'}`,
              package: file.owner,
              file: file.rel,
              line: ref.line,
              specifier: ref.specifier,
              kind: ref.kind,
            });
          }
        } else if (ownerPkg) {
          target = ownerPkg.name;
          report({
            code: 'relative-cross-package-import',
            message: `相对导入 ${ref.specifier} 直接进入项目包 ${ownerPkg.name}，应改用公开入口`,
            target: ownerPkg.name,
            file: file.rel,
            line: ref.line,
            specifier: ref.specifier,
            kind: ref.kind,
          });
        } else if (!isInside(root, base)) {
          report({
            code: 'relative-escape-repository',
            message: `相对导入 ${ref.specifier} 越出仓库根目录`,
            file: file.rel,
            line: ref.line,
            specifier: ref.specifier,
            kind: ref.kind,
          });
        }
      }

      if (file.owner && target && target !== file.owner) {
        usedDependencies.get(file.owner)?.add(target);
        // 跨包相对导入本身已单独报错；不再要求为其声明依赖，避免同一处问题重复计数。
        if (!viaRelative) {
          const declared = Boolean(packageByName.get(file.owner)?.manifest.dependencies?.[target]);
          if (!declared) {
            report({
              code: 'undeclared-dependency',
              message: `${file.owner} 引用了 ${target}，但 package.json dependencies 未声明`,
              package: file.owner,
              target,
              file: file.rel,
              line: ref.line,
              specifier: ref.specifier,
              kind: ref.kind,
            });
          }
        }
      }

      if (
        file.owner &&
        target &&
        target !== file.owner &&
        (file.role === 'production' || file.role === 'package-test')
      ) {
        const scope: EdgeScope = file.role === 'production' ? 'production' : 'package-test';
        const edgeRef: EdgeRef = {
          file: file.rel,
          line: ref.line,
          kind: ref.kind,
          specifier: ref.specifier,
          viaRelative,
          scope,
        };
        if (ref.kind === 'value') addEdge(valueEdges, file.owner, target, edgeRef);
        addEdge(typeEdges, file.owner, target, edgeRef);
      }

      resolvedRefs.push({ file, ref, target });
    }
  }

  for (const pkg of packages) {
    const manifestRel = toPosix(relative(root, join(pkg.dir, 'package.json')));
    for (const dependency of Object.keys(pkg.manifest.dependencies ?? {})) {
      if (!dependency.startsWith('@weave/') || dependency === pkg.name) continue;
      if (!packageByName.has(dependency)) {
        report({
          code: 'unknown-workspace-dependency',
          message: `${pkg.name} 在 package.json 声明了未知工作区包 ${dependency}`,
          package: pkg.name,
          target: dependency,
          file: manifestRel,
        });
        continue;
      }
      if (!usedDependencies.get(pkg.name)?.has(dependency)) {
        report({
          code: 'unused-dependency',
          message: `${pkg.name} 在 package.json 声明了 ${dependency}，但生产源码与包内测试均未引用`,
          package: pkg.name,
          target: dependency,
          file: manifestRel,
        });
      }
    }
  }

  if (active.has('P3')) {
    const core = packageByName.get('@weave/core');
    if (core) {
      const manifestRel = toPosix(relative(root, join(core.dir, 'package.json')));
      for (const section of DEPENDENCY_SECTIONS) {
        if (Object.prototype.hasOwnProperty.call(core.manifest[section] ?? {}, 'express')) {
          report({
            code: 'P3-core-express-dependency',
            message: `P3 起 Core 的 ${section} 中不得保留 express`,
            package: core.name,
            target: 'express',
            file: manifestRel,
          });
        }
      }
    }
  }

  const contractsBottomLayer = new Set(
    options.contractsBottomLayerPackages ?? CONTRACTS_BOTTOM_LAYER_PACKAGES,
  );
  for (const { file, ref, target } of resolvedRefs) {
    const owner = file.owner;
    if (
      active.has('P4') &&
      ref.specifier === '@weave/runtime/host' &&
      owner !== '@weave/core' &&
      owner !== '@weave/runtime'
    ) {
      report({
        code: 'P4-runtime-host-restricted',
        message: '只有 Core 宿主可以跨包访问 @weave/runtime/host',
        package: owner ?? undefined,
        target: '@weave/runtime',
        file: file.rel,
        line: ref.line,
        specifier: ref.specifier,
        kind: ref.kind,
      });
    }
    if (!owner) continue;
    const crossTarget = target && target !== owner ? target : null;
    const base = {
      package: owner,
      target: crossTarget ?? undefined,
      file: file.rel,
      line: ref.line,
      specifier: ref.specifier,
      kind: ref.kind,
    };

    if (active.has('P1') && owner === '@weave/contracts' && crossTarget) {
      if (ref.kind !== 'type') {
        report({
          ...base,
          code: 'P1-contracts-value-import',
          message: `Contracts 只能以类型方式引用底层包，但以值方式导入了 ${ref.specifier}`,
        });
      }
      if (!contractsBottomLayer.has(crossTarget)) {
        report({
          ...base,
          code: 'P1-contracts-non-bottom-dependency',
          message: `Contracts 不得引用非底层包 ${crossTarget}（仅允许 ${[...contractsBottomLayer].join(', ')} 的类型）`,
        });
      }
    }

    if (
      active.has('P2') &&
      owner === '@weave/projects' &&
      crossTarget &&
      P2_PROJECTS_FORBIDDEN.includes(crossTarget)
    ) {
      report({
        ...base,
        code: 'P2-projects-forbidden-dependency',
        message: `P2 起 Projects 不得导入 ${crossTarget}`,
      });
    }

    if (active.has('P3')) {
      if (owner === '@weave/core') {
        if (isExpressSpecifier(ref.specifier)) {
          report({
            ...base,
            code: 'P3-core-forbidden-import',
            target: 'express',
            message: `P3 起 Core 不得导入 Express（${ref.specifier}）`,
          });
        } else if (crossTarget === '@weave/http') {
          report({
            ...base,
            code: 'P3-core-forbidden-import',
            message: 'P3 起 Core 不得导入 @weave/http',
          });
        }
      }
      if (owner === '@weave/http') {
        if (crossTarget && P3_HTTP_FORBIDDEN.includes(crossTarget)) {
          report({
            ...base,
            code: 'P3-http-forbidden-dependency',
            message: `P3 起 HTTP 不得访问 ${crossTarget}`,
          });
        }
        const symbolCheckable = crossTarget !== null || !ref.specifier.startsWith('.');
        if (symbolCheckable) {
          for (const name of ref.names) {
            if (P3_HTTP_FORBIDDEN_SYMBOLS.includes(name)) {
              report({
                ...base,
                code: 'P3-http-forbidden-symbol',
                message: `P3 起 HTTP 不得访问 ${name}（来自 ${ref.specifier}）`,
              });
            }
          }
        }
      }
    }

    if (
      active.has('P4') &&
      owner === '@weave/runtime' &&
      crossTarget &&
      P4_RUNTIME_FORBIDDEN.includes(crossTarget)
    ) {
      report({
        ...base,
        code: 'P4-runtime-forbidden-dependency',
        message: `P4 起 Runtime 不得导入 ${crossTarget}`,
      });
    }

    if (
      active.has('P5') &&
      owner === '@weave/delivery' &&
      crossTarget &&
      P5_DELIVERY_FORBIDDEN.includes(crossTarget)
    ) {
      report({
        ...base,
        code: 'P5-delivery-forbidden-dependency',
        message: `P5 起 Delivery 不得导入 ${crossTarget}`,
      });
    }
  }

  const violations = [...rawViolations].sort(compareViolations);

  const nodes = packages.map((pkg) => pkg.name);
  const graphs = {
    value: finalizeGraph(nodes, valueEdges),
    type: finalizeGraph(nodes, typeEdges),
  };

  return {
    root,
    packages,
    packageByName,
    sourceFiles,
    graphs,
    cycles: {
      value: findShortestCycles(graphs.value),
      type: findShortestCycles(graphs.type),
    },
    violations,
    detectedPhases,
    activePhases,
    stats: {
      productionFiles: packages.reduce((count, pkg) => count + pkg.productionFiles.length, 0),
      packageTestFiles: packages.reduce((count, pkg) => count + pkg.testFiles.length, 0),
      sharedTestFiles: sharedFiles.length,
      imports: sourceFiles.reduce((count, file) => count + file.imports.length, 0),
    },
  };
}
