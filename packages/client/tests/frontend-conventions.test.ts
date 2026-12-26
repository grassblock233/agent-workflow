/**
 * 前端静态约定检查。
 *
 * 运行：
 *   node --import tsx --test packages/client/tests/frontend-conventions.test.ts
 * 生成当前违规清单（只读扫描 + 写报告，不跑断言）：
 *   node --import tsx packages/client/tests/frontend-conventions.test.ts --report
 *   （报告默认写到 <repo>/.cache/work/frontend-conventions-violations.md，可用 WEAVE_CONVENTIONS_REPORT 覆盖）
 *
 * 依据：.agents/skills/shadcn/rules/* 与 docs/guides/ui-system.md 中记录的界面架构边界。
 * 检查只约束稳定的架构边界，不限制合理的运行期几何值；失败时优先修正实现，
 * 确需调整例外时先同步 UI 体系文档与决策笔记。
 *
 * 架构边界（改这里前请同步 UI 体系文档）：
 *   1. 样式入口：packages/client/src 只保留 styles/{app,react-flow,markdown}.css；app.css 不导入旧业务
 *      CSS、bootstrap-icons 或 layer(legacy)，也不含 --legacy-* 与旧兼容别名。工作台外壳与面板的
 *      布局规则已由组件工具类、react-flow.css 与 app.css 的桌面/基础规则承担。
 *   2. 面板尺寸：只保留 usePanelResize + PanelSeparator 一套引擎；旧的 PanelResize/VerticalResize 薄封装
 *      已删除，KEEP_THIN_PANEL_ADAPTERS 仅作应急开关。
 *   3. 图标：统一使用 Lucide 组件对象，不设字符串图标名白名单（ICON_NAME_ALLOWLIST 为空）。
 *   4. 行内样式：默认只允许几何值与 CSS 自定义属性；当前没有放行的例外（INLINE_STYLE_EXCEPTIONS 为空），
 *      React Flow 的运行期数据样式须走语义变量。
 *   5. 旧 primitives/ 目录与 useModalDialog 已删除；CopyButton 在 components/patterns/copy-button.tsx，
 *      JsonField 在 components/patterns/json-field.tsx，MarkdownText 在 lib/markdown-text.tsx。
 *   6. ResizeObserver：run/approval/conversation 中只允许 RESIZE_OBSERVER_MEASUREMENT_ALLOWLIST 列出的文件
 *      （仅 run/CollapsibleText.tsx 的行数溢出测量，且不得伴随滚动跟随信号）；其他 ResizeObserver 或
 *      IntersectionObserver 跟随一律违规。
 *   7. 过程与团队消息通过 MessageScroller 组合呈现（允许业务文件委托给局部模块/共享组合）；
 *      命令、运行、团队等消息区域不得手写 onScroll/scroll 监听或 scrollTop 跟随。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/* -------------------------------------------------------------------------- */
/* 开关与例外                                                                */
/* -------------------------------------------------------------------------- */

/** 见文件头边界 2：默认删除薄封装；开关仅作应急。 */
const KEEP_THIN_PANEL_ADAPTERS = false;

/** 见文件头边界 3：保持为空；仅作应急机制（需书面确认）。 */
const ICON_NAME_ALLOWLIST: readonly string[] = [];

/** 见文件头边界 6：仅 CollapsibleText 的行数溢出测量可保留 ResizeObserver（且不得伴随跟随信号）。 */
const RESIZE_OBSERVER_MEASUREMENT_ALLOWLIST: readonly string[] = [
  'packages/client/src/run/CollapsibleText.tsx',
];

/** 见文件头边界 4。key 为仓库相对路径；值只列允许的例外属性名；当前为空。 */
const INLINE_STYLE_EXCEPTIONS: Readonly<Record<string, readonly string[]>> = {};

/** 见文件头边界 1。若后续调整样式文件划分，请同步更新此清单与文档。 */
const REQUIRED_FINAL_CSS = [
  'packages/client/src/styles/app.css',
  'packages/client/src/styles/react-flow.css',
  'packages/client/src/styles/markdown.css',
] as const;

const ALLOWED_CSS: ReadonlySet<string> = new Set(REQUIRED_FINAL_CSS);

/* -------------------------------------------------------------------------- */
/* 规则表                                                                    */
/* -------------------------------------------------------------------------- */

const RULES = [
  { id: 'css-files', title: 'CSS 白名单', expectation: 'packages/client/src 只允许 styles/app.css、styles/react-flow.css、styles/markdown.css' },
  { id: 'css-required', title: '最终 CSS 文件', expectation: 'app.css / react-flow.css / markdown.css 均存在' },
  { id: 'app-css-imports', title: 'app.css 入口', expectation: '不再 import 旧业务 CSS / bootstrap-icons / layer(legacy)' },
  { id: 'app-css-old-vars', title: 'app.css 旧变量', expectation: '不再含 --legacy-* 与兼容别名定义/引用' },
  { id: 'css-imports', title: 'TS/TSX 导入 CSS', expectation: '只有 src/index.ts 可导入 CSS，且只能导入允许的 3 个样式文件' },
  { id: 'deps-banned', title: '禁用依赖', expectation: '根与 packages/client 不出现 bootstrap-icons / @radix-ui/* / sonner / react-hook-form / zod / react-resizable-panels' },
  { id: 'deps-required', title: '必需依赖', expectation: '根保留 tailwindcss/@tailwindcss/vite/tw-animate-css/shadcn；client 保留 @base-ui/react/@shadcn/react/cn/class-variance-authority/lucide-react/shiki' },
  { id: 'banned-imports', title: '禁用源码依赖', expectation: '应用源码不 import 上述禁用包' },
  { id: 'removed-files', title: '旧原语/旧文件', expectation: 'primitives/Icon|Select|SuccessToasts、projects/useModalDialog、VerticalResize、PanelResize 最终删除（薄适配开关仅应急，见文件头）' },
  { id: 'primitives-gone', title: '旧 primitives 目录', expectation: '旧 primitives/ 目录整体删除（保留逻辑迁往 lib/patterns）' },
  { id: 'removed-symbols', title: '旧符号引用', expectation: '不再引用 useModalDialog / useDropdown / SuccessToasts / useSuccessToast / useErrorToast / primitives/Select' },
  { id: 'panel-engine', title: '面板尺寸引擎', expectation: 'usePanelResize + PanelSeparator 保留；若保留薄封装须仅为适配' },
  { id: 'native-controls', title: '原生控件', expectation: '业务 TSX/TS 不直接使用 <dialog>/<select>/<details>/<summary>' },
  { id: 'native-confirm', title: '原生确认框', expectation: '业务代码不使用 window.confirm / confirm()' },
  { id: 'icon-wrapper', title: '旧 Icon 包装', expectation: '不再 import primitives/Icon 或使用 <Icon name=...>' },
  { id: 'icon-name', title: '字符串图标表', expectation: '不出现 IconName / icon: "name" / 字符串到图标组件映射（白名单见文件头）' },
  { id: 'bootstrap-icons', title: 'Bootstrap Icons 残留', expectation: '源码/入口不再引用 bootstrap-icons 或 bi- 图标类' },
  { id: 'leftover-markers', title: '生成物 marker', expectation: 'components/ui、hooks、lib、patterns 不残留 IconPlaceholder / @/registry 路径' },
  { id: 'base-ui-business', title: 'Base UI 业务导入', expectation: 'components/ui 之外不 import @base-ui/react' },
  { id: 'base-ui-public', title: 'Base UI 公共路径', expectation: 'components/ui 只允许 @base-ui/react 顶层公共导出，不得 internals/esm/cjs' },
  { id: 'raw-color', title: '原始颜色值', expectation: '业务 TSX/TS（ui 与 lib/highlighter.tsx 除外）不出现 hex/rgb/rgba/hsl/oklch' },
  { id: 'space-utils', title: 'space-x/y', expectation: '业务 TSX/TS 不使用 space-x-* / space-y-*' },
  { id: 'dark-overrides', title: 'dark: 颜色覆盖', expectation: 'components/ui 之外不手写 dark: 颜色覆盖' },
  { id: 'inline-style', title: '行内样式', expectation: '业务 TSX/TS 行内样式不表达间距/字体/边框/颜色/状态（几何与 --* 允许，例外见文件头）' },
  { id: 'style-element', title: '内嵌 style 元素', expectation: '业务 TSX 不内嵌 <style>（CSS 只能从唯一入口导入）' },
  { id: 'ui-domain', title: 'ui 依赖方向', expectation: 'components/ui 只依赖 ui 自身 / @/lib / @/hooks，不导入业务领域或 patterns' },
  { id: 'patterns-domain', title: 'patterns 依赖方向', expectation: 'components/patterns 不导入业务领域' },
  { id: 'patterns-imports', title: 'patterns 依赖范围', expectation: 'components/patterns 只依赖 ui/lib/hooks 与基础库（react/lucide-react/cn/cva）' },
  { id: 'scroll-follow', title: '手写滚动/跟随', expectation: 'run/approval/conversation 不使用 onScroll/scroll 监听/IntersectionObserver/scrollTop/ResizeObserver（仅 CollapsibleText 行数测量例外，且不得伴随跟随信号）' },
  { id: 'process-messagescroller', title: '过程消息原语', expectation: 'ProcessView/TeamWorkspace 等过程与团队消息使用 MessageScroller 组合' },
  { id: 'old-vars-business', title: '旧 CSS 变量引用', expectation: '业务 TSX/TS 不引用 var(--legacy-*) / --paper / --surface* / --ink* / --line* / --amber* / --ease 等旧变量' },
  { id: 'web-csp', title: 'Web 入口与 CSP', expectation: 'apps/web/index.html 无内联 script/style；appearance.js 外置；CSP script-src 不放宽' },
] as const;

type RuleId = (typeof RULES)[number]['id'];
const RULE_ORDER = RULES.map((rule) => rule.id);
const RULE_TITLE = new Map<string, string>(RULES.map((rule) => [rule.id, rule.title]));

type Violation = {
  rule: RuleId;
  file: string;
  line: number;
  detail: string;
};

type Note = {
  kind: string;
  file: string;
  line: number;
  detail: string;
};

/* -------------------------------------------------------------------------- */
/* 仓库根与基础读取                                                          */
/* -------------------------------------------------------------------------- */

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
/**
 * 按约定：测试落到 packages/client/tests/ 时 ../../../ 就是仓库根。
 * 也可用 WEAVE_REPO_ROOT 显式指定仓库根。
 */
const LANDED_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const ROOT = process.env.WEAVE_REPO_ROOT
  ? resolve(process.env.WEAVE_REPO_ROOT)
  : existsSync(join(LANDED_ROOT, 'packages/client/src'))
    ? resolve(LANDED_ROOT)
    : resolve(MODULE_DIR, '../..');

const CLIENT_SRC = join(ROOT, 'packages/client/src');
const UI_DIR = join(CLIENT_SRC, 'components/ui');
const PATTERNS_DIR = join(CLIENT_SRC, 'components/patterns');
const PROCESS_DIRS = ['run', 'approval', 'conversation'] as const;

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.desktop-build', '.git', '.cache', '.next', 'coverage']);

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

function rel(path: string): string {
  return toPosix(relative(ROOT, path));
}

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

function makeLineOf(source: string): (index: number) => number {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') starts.push(i + 1);
  return (index: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** 把 JS/TS 注释替换为等长空白（保留换行与字符串/模板/正则），便于正则匹配不误报注释。 */
function stripComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  let state: 'code' | 'single' | 'double' | 'template' | 'regex' | 'line' | 'block' = 'code';
  let prevSignificant = '';
  let lastWord = '';
  let regexClass = false;
  const regexPrefixChars = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '+', '-', '*', '%', '^', '~', '<', '>']);
  const regexPrefixWords = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
  while (i < n) {
    const c = source[i]!;
    const next = i + 1 < n ? source[i + 1]! : '';
    if (state === 'line') {
      if (c === '\n') {
        out.push('\n');
        state = 'code';
      } else out.push(' ');
      i++;
      continue;
    }
    if (state === 'block') {
      if (c === '*' && next === '/') {
        out.push(' ', ' ');
        i += 2;
        state = 'code';
        continue;
      }
      out.push(c === '\n' ? '\n' : ' ');
      i++;
      continue;
    }
    if (state === 'single' || state === 'double') {
      out.push(c);
      if (c === '\\' && i + 1 < n) {
        out.push(source[i + 1]!);
        i += 2;
        continue;
      }
      if (c === (state === 'single' ? "'" : '"')) state = 'code';
      i++;
      continue;
    }
    if (state === 'template') {
      out.push(c);
      if (c === '\\' && i + 1 < n) {
        out.push(source[i + 1]!);
        i += 2;
        continue;
      }
      if (c === '`') state = 'code';
      i++;
      continue;
    }
    if (state === 'regex') {
      out.push(c);
      if (c === '\\' && i + 1 < n) {
        out.push(source[i + 1]!);
        i += 2;
        continue;
      }
      if (c === '\n') {
        // 非法/误判的正则：回到 code，避免吞掉整份文件
        state = 'code';
        i++;
        continue;
      }
      if (c === '[') regexClass = true;
      else if (c === ']') regexClass = false;
      else if (c === '/' && !regexClass) state = 'code';
      i++;
      continue;
    }
    // code
    if (c === '/' && next === '/') {
      // JSX 文本里的 https:// 等协议前缀不当作注释
      if (i > 0 && source[i - 1] === ':') {
        out.push(c);
        i++;
        continue;
      }
      out.push(' ', ' ');
      i += 2;
      state = 'line';
      continue;
    }
    if (c === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      state = 'block';
      continue;
    }
    if (c === "'") {
      out.push(c);
      state = 'single';
      i++;
      prevSignificant = "'";
      lastWord = '';
      continue;
    }
    if (c === '"') {
      out.push(c);
      state = 'double';
      i++;
      prevSignificant = '"';
      lastWord = '';
      continue;
    }
    if (c === '`') {
      out.push(c);
      state = 'template';
      i++;
      prevSignificant = '`';
      lastWord = '';
      continue;
    }
    if (
      c === '/' &&
      next !== '>' &&
      source[i - 1] !== '<' &&
      (regexPrefixWords.has(lastWord) || regexPrefixChars.has(prevSignificant))
    ) {
      out.push(c);
      state = 'regex';
      regexClass = false;
      i++;
      continue;
    }
    out.push(c);
    if (/\s/.test(c)) {
      // 保留上一个有意义字符与词，用于判断后续 / 是否为正则
    } else if (/[A-Za-z0-9_$]/.test(c)) {
      lastWord = prevSignificant !== '' && /[A-Za-z0-9_$]/.test(prevSignificant) ? lastWord + c : c;
      prevSignificant = c;
    } else {
      prevSignificant = c;
      lastWord = '';
    }
    i++;
  }
  return out.join('');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function firstMatchDetail(line: string, max = 100): string {
  return line.trim().slice(0, max);
}

/* -------------------------------------------------------------------------- */
/* 文件集合                                                                  */
/* -------------------------------------------------------------------------- */

const clientFiles = walk(CLIENT_SRC);
const clientTs = clientFiles.filter((file) => /\.(tsx|ts)$/.test(file));
const uiFiles = clientTs.filter((file) => rel(file).startsWith('packages/client/src/components/ui/'));
const patternFiles = clientTs.filter((file) => rel(file).startsWith('packages/client/src/components/patterns/'));
const businessTs = clientTs.filter(
  (file) =>
    !rel(file).startsWith('packages/client/src/components/ui/') &&
    rel(file) !== 'packages/client/src/lib/highlighter.tsx',
);
const processTs = clientTs.filter((file) =>
  PROCESS_DIRS.some((dir) => rel(file).startsWith(`packages/client/src/${dir}/`)),
);

const sourceCache = new Map<string, { raw: string; stripped: string; lineOf: (index: number) => number }>();
function source(file: string) {
  let cached = sourceCache.get(file);
  if (!cached) {
    const raw = read(file);
    cached = { raw, stripped: stripComments(raw), lineOf: makeLineOf(raw) };
    sourceCache.set(file, cached);
  }
  return cached;
}

/* -------------------------------------------------------------------------- */
/* 扫描器                                                                    */
/* -------------------------------------------------------------------------- */

type ScanResult = {
  violations: Violation[];
  notes: Note[];
  facts: {
    cssFiles: string[];
    oldCssFiles: string[];
    missingFinalCss: string[];
    oldPrimitives: string[];
    panelAdapterStatus: { file: string; exists: boolean; thin: boolean; reason: string }[];
    inlineExcepted: string[];
    unresolvedStyle: string[];
    resizeObservers: string[];
    scrollIntoView: string[];
    legacyVarsUsedByTsx: string[];
    buildArtifactsWithBootstrap: string[];
    oldVarDefinitions: string[];
  };
};

function scan(): ScanResult {
  if (!existsSync(CLIENT_SRC)) {
    throw new Error(`找不到 packages/client/src；ROOT 解析为 ${ROOT}。请在仓库内运行或设置 WEAVE_REPO_ROOT。`);
  }
  const violations: Violation[] = [];
  const notes: Note[] = [];
  const add = (rule: RuleId, file: string, line: number, detail: string) => {
    violations.push({ rule, file, line, detail });
  };
  const note = (kind: string, file: string, line: number, detail: string) => {
    notes.push({ kind, file, line, detail });
  };

  /* ---------------------------- 1. CSS ---------------------------- */

  const allClientCss = clientFiles.filter((file) => file.endsWith('.css'));
  const cssFiles = allClientCss.map(rel).sort();
  const oldCssFiles = cssFiles.filter((file) => !ALLOWED_CSS.has(file));
  for (const file of oldCssFiles) add('css-files', file, 1, '不在允许的三份样式文件中（应删除或并入 app/react-flow/markdown）');
  const missingFinalCss = REQUIRED_FINAL_CSS.filter((file) => !existsSync(join(ROOT, file)));
  for (const file of missingFinalCss) add('css-required', file, 1, '样式文件缺失（若调整划分请同步 REQUIRED_FINAL_CSS 与文档）');

  const appCssPath = join(CLIENT_SRC, 'styles/app.css');
  let appCss = '';
  const oldVarDefinitions: string[] = [];
  if (existsSync(appCssPath)) {
    appCss = read(appCssPath);
    const appLineOf = makeLineOf(appCss);
    // 去 CSS 注释（保留换行/位置）后再查旧变量与 import
    const cssNoComments = appCss.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
    const allowedModules = new Set([
      'tailwindcss',
      'tw-animate-css',
      'shadcn/tailwind.css',
      '@xyflow/react/dist/style.css',
      // 参考界面的 Inter 字体随应用构建，只允许这一份字体样式表。
      '@fontsource-variable/inter/wght.css',
    ]);
    const flaggedImportLines = new Set<number>();
    for (const match of cssNoComments.matchAll(/@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/g)) {
      const spec = match[1]!;
      const line = appLineOf(match.index);
      const rest = cssNoComments.slice(match.index);
      const semi = rest.indexOf(';');
      const statement = semi >= 0 ? rest.slice(0, semi + 1) : rest;
      const legacyLayer = /layer\(legacy\)/.test(statement);
      if (spec.startsWith('.')) {
        const resolved = toPosix(relative(ROOT, resolve(dirname(appCssPath), spec)));
        if (!ALLOWED_CSS.has(resolved)) {
          flaggedImportLines.add(line);
          add('app-css-imports', 'packages/client/src/styles/app.css', line, `仍在 import 旧样式/不允许的相对样式：${spec}${legacyLayer ? '（layer(legacy)）' : ''}`);
        }
      } else if (!allowedModules.has(spec)) {
        flaggedImportLines.add(line);
        add('app-css-imports', 'packages/client/src/styles/app.css', line, `不允许的样式依赖：${spec}${legacyLayer ? '（layer(legacy)）' : ''}（bootstrap-icons 等第三方业务样式应删除）`);
      }
    }
    for (const match of cssNoComments.matchAll(/layer\(legacy\)/g)) {
      const line = appLineOf(match.index);
      if (flaggedImportLines.has(line)) continue;
      add('app-css-imports', 'packages/client/src/styles/app.css', line, '仍在使用 layer(legacy) 旧样式层');
    }
    // 旧变量：--legacy-* 任意出现；旧兼容别名定义与 var(...) 引用
    const oldVarName = 'legacy-[\\w-]+|paper|surface(?:-[\\w-]+)?|ink(?:-[\\w-]+)?|line|line-strong|amber(?:-[\\w-]+)?|ok|danger(?:-[\\w-]+)?|folder|field|shadow-card|ease|mono';
    const oldVarDefinition = new RegExp(`--(?:${oldVarName})\\s*:`, 'g');
    const oldVarUsage = new RegExp(`var\\(\\s*--(?:${oldVarName})\\s*[,)]`, 'g');
    const reportedOldVarLines = new Set<number>();
    for (const match of cssNoComments.matchAll(oldVarDefinition)) {
      const line = appLineOf(match.index);
      reportedOldVarLines.add(line);
      oldVarDefinitions.push(`${line}: ${match[0]}`);
      add('app-css-old-vars', 'packages/client/src/styles/app.css', line, `旧兼容别名仍存在：${match[0]}`);
    }
    for (const match of cssNoComments.matchAll(oldVarUsage)) {
      const line = appLineOf(match.index);
      if (reportedOldVarLines.has(line)) continue;
      add('app-css-old-vars', 'packages/client/src/styles/app.css', line, `仍引用旧变量：${match[0]}`);
    }
    for (const match of cssNoComments.matchAll(/--legacy-[\w-]*/g)) {
      const line = appLineOf(match.index);
      if (reportedOldVarLines.has(line)) continue;
      reportedOldVarLines.add(line);
      add('app-css-old-vars', 'packages/client/src/styles/app.css', line, `仍出现 --legacy-*：${match[0]}`);
    }

    /* ---------------------- 2. TS/TSX 导入 CSS ---------------------- */
    for (const file of [...clientTs, ...walk(join(ROOT, 'apps/web/src')).filter((f) => /\.(tsx|ts)$/.test(f))]) {
      const { stripped, lineOf } = source(file);
      const fileRel = rel(file);
      for (const match of stripped.matchAll(/(?:import\s+(?:[^'"]*?\s+from\s+)?|export\s+[^'"]*?\s+from\s+)['"]([^'"]+\.css)['"]/g)) {
        const spec = match[1]!;
        const target = spec.startsWith('.') ? toPosix(relative(ROOT, resolve(dirname(file), spec))) : spec;
        const line = lineOf(match.index);
        if (fileRel !== 'packages/client/src/index.ts') {
          add('css-imports', fileRel, line, `只有 src/index.ts 可以导入 CSS；此处导入 ${spec}`);
        } else if (!target.startsWith('packages/client/src/styles/') || !ALLOWED_CSS.has(target)) {
          add('css-imports', fileRel, line, `index.ts 只能导入允许的 3 个样式文件，实际为 ${spec}`);
        }
      }
    }
  }

  /* ---------------------------- 3. 依赖 ---------------------------- */

  const bannedDeps = ['bootstrap-icons', 'sonner', 'react-hook-form', 'zod', 'react-resizable-panels'];
  const readPackage = (file: string): Record<string, Record<string, string>> => {
    const path = join(ROOT, file);
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(read(path)) as Record<string, unknown>;
    const sections: Record<string, Record<string, string>> = {};
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const value = parsed[key];
      if (value && typeof value === 'object') sections[key] = value as Record<string, string>;
    }
    return sections;
  };
  const depLookup = (sections: Record<string, Record<string, string>>, name: string): string | undefined => {
    for (const section of Object.values(sections)) {
      if (Object.prototype.hasOwnProperty.call(section, name)) return section[name];
    }
    return undefined;
  };
  for (const file of ['package.json', 'packages/client/package.json']) {
    const sections = readPackage(file);
    for (const name of bannedDeps) {
      if (depLookup(sections, name) !== undefined) add('deps-banned', file, 1, `禁用依赖仍存在：${name}`);
    }
    for (const section of Object.values(sections)) {
      for (const dep of Object.keys(section)) {
        if (dep.startsWith('@radix-ui/')) add('deps-banned', file, 1, `禁用依赖仍存在：${dep}`);
      }
    }
  }
  const rootSections = readPackage('package.json');
  for (const name of ['tailwindcss', '@tailwindcss/vite', 'tw-animate-css', 'shadcn']) {
    if (depLookup(rootSections, name) === undefined) add('deps-required', 'package.json', 1, `根依赖缺少 ${name}`);
  }
  const clientSections = readPackage('packages/client/package.json');
  for (const name of ['@base-ui/react', '@shadcn/react', 'cn', 'class-variance-authority', 'lucide-react', 'shiki']) {
    if (depLookup(clientSections, name) === undefined) add('deps-required', 'packages/client/package.json', 1, `client 依赖缺少 ${name}`);
  }
  // 源码 import 禁用包（防 vendored / 绕过 package.json）
  const bannedImportRe = /(?:from\s+|import\s*)['"](bootstrap-icons(?:\/[^'"]*)?|@radix-ui\/[^'"]+|sonner|react-hook-form|zod|react-resizable-panels)['"]/g;
  for (const file of [...businessTs, ...uiFiles, ...walk(join(ROOT, 'apps/web/src')).filter((f) => /\.(tsx|ts)$/.test(f))]) {
    const { stripped, lineOf } = source(file);
    for (const match of stripped.matchAll(bannedImportRe)) {
      add('banned-imports', rel(file), lineOf(match.index), `源码导入禁用依赖：${match[1]}`);
    }
  }

  /* ------------------- 4. 旧原语 / 旧文件 / 面板引擎 ------------------- */

  const primitivesDir = join(CLIENT_SRC, 'primitives');
  const oldPrimitives = existsSync(primitivesDir) ? walk(primitivesDir).map(rel) : [];
  if (oldPrimitives.length > 0) {
    add('primitives-gone', 'packages/client/src/primitives', 1, `旧 primitives/ 目录应整体删除；当前仍有：${oldPrimitives.map((f) => f.split('/').pop()).join(', ')}`);
  }
  const alwaysRemoved = [
    'packages/client/src/primitives/Icon.tsx',
    'packages/client/src/primitives/Select.tsx',
    'packages/client/src/primitives/SuccessToasts.tsx',
    'packages/client/src/projects/useModalDialog.ts',
  ];
  for (const file of alwaysRemoved) {
    if (existsSync(join(ROOT, file))) add('removed-files', file, 1, '旧原语/旧文件不应恢复，应删除（旧引用改走 ui/patterns/lib）');
  }
  const panelAdapterCandidates: { file: string; expectImports: string[] }[] = [
    { file: 'packages/client/src/layout/PanelResize.tsx', expectImports: ['usePanelResize', 'PanelSeparator'] },
    { file: 'packages/client/src/projects/VerticalResize.tsx', expectImports: ['usePanelResize', 'PanelSeparator'] },
  ];
  const panelAdapterStatus: ScanResult['facts']['panelAdapterStatus'] = [];
  function thinAdapterReason(file: string): string {
    const full = join(ROOT, file);
    if (!existsSync(full)) return '不存在';
    const text = stripComments(read(full));
    const missingImports = ['usePanelResize', 'PanelSeparator'].filter(
      (name) => !new RegExp(`from\\s+['"][^'"]*${name}['"]`).test(text),
    );
    if (missingImports.length) return `未导入 ${missingImports.join('/')}`;
    if (!/\busePanelResize\s*\(/.test(text)) return '未调用 usePanelResize';
    if (!/<PanelSeparator\b/.test(text)) return '未渲染 PanelSeparator';
    const forbidden: [RegExp, string][] = [
      [/onPointer(?:Down|Move|Up|Cancel)|onLostPointerCapture|onKeyDown/, '仍含拖动/键盘处理'],
      [/addEventListener\s*\(/, '仍监听 DOM 事件'],
      [/setPointerCapture|releasePointerCapture/, '仍处理指针捕获'],
      [/localStorage|sessionStorage|document\.cookie/, '仍处理持久化'],
      [/sidebarSnap|panelOverscroll|getBoundingClientRect|Math\.(?:min|max)\(/, '仍含尺寸/折叠计算'],
    ];
    for (const [re, message] of forbidden) if (re.test(text)) return message;
    return '';
  }
  for (const { file } of panelAdapterCandidates) {
    const exists = existsSync(join(ROOT, file));
    const reason = thinAdapterReason(file);
    const thin = exists && reason === '';
    panelAdapterStatus.push({ file, exists, thin, reason: reason || '薄适配（仅 usePanelResize + PanelSeparator）' });
    if (!KEEP_THIN_PANEL_ADAPTERS) {
      if (exists) {
        add('removed-files', file, 1, '旧原语/薄封装已删除，不应恢复；面板引擎只保留 usePanelResize + PanelSeparator（KEEP_THIN_PANEL_ADAPTERS 仅应急）');
      }
    } else if (!exists) {
      add('panel-engine', file, 1, '已选择保留薄封装，但文件不存在');
    } else if (!thin) {
      add('panel-engine', file, 1, `薄封装断言失败：${reason}`);
    }
  }
  for (const file of ['packages/client/src/layout/usePanelResize.ts', 'packages/client/src/layout/PanelSeparator.tsx']) {
    if (!existsSync(join(ROOT, file))) add('panel-engine', file, 1, '面板尺寸引擎文件缺失（usePanelResize / PanelSeparator 应保留）');
  }

  // 已移除符号引用（旧定义文件自身由 removed-files 覆盖，不重复计入 symbols）
  const ownRemovedFiles = new Set([
    'packages/client/src/primitives/Select.tsx',
    'packages/client/src/projects/useModalDialog.ts',
    'packages/client/src/primitives/Icon.tsx',
  ]);
  const removedSymbolRe = /\b(useModalDialog|useDropdown|SuccessToasts|useSuccessToast|useErrorToast)\b/g;
  for (const file of businessTs) {
    const fileRel = rel(file);
    if (ownRemovedFiles.has(fileRel)) continue;
    const { stripped, lineOf } = source(file);
    for (const match of stripped.matchAll(/from\s+['"]([^'"]*primitives\/(?:Select|SuccessToasts))['"]/g)) {
      add('removed-symbols', fileRel, lineOf(match.index), `仍导入旧原语：${match[1]}`);
    }
    for (const match of stripped.matchAll(removedSymbolRe)) {
      add('removed-symbols', fileRel, lineOf(match.index), `仍引用已移除符号：${match[1]}`);
    }
  }

  /* -------------------- 5. 业务 TSX/TS：控件与图标 -------------------- */

  for (const file of businessTs) {
    const fileRel = rel(file);
    const { stripped, lineOf } = source(file);

    // 原生控件
    for (const match of stripped.matchAll(/<(dialog|select|details|summary)(?=[\s/>])/g)) {
      add('native-controls', fileRel, lineOf(match.index), `原生 <${match[1]}>；改用 Dialog/Select/Accordion/Collapsible 等`);
    }

    // 原生 confirm
    const declaresLocalConfirm = /(?:function|const|let|var)\s+confirm\b/.test(stripped);
    for (const match of stripped.matchAll(/(?:window|globalThis)\s*\.\s*confirm\s*\(|(?<![.\w$])confirm\s*\(/g)) {
      const isWindow = /^(?:window|globalThis)/.test(match[0]);
      if (!isWindow && declaresLocalConfirm) continue;
      add('native-confirm', fileRel, lineOf(match.index), `原生 ${match[0].replace(/\s+/g, '')}；改用 AlertDialog / confirm-dialog pattern`);
    }
  }

  // 旧 Icon 包装（按文件汇总，避免 100+ 行刷屏；报告里带用法行）
  for (const file of businessTs) {
    const fileRel = rel(file);
    if (fileRel === 'packages/client/src/primitives/Icon.tsx') continue;
    const { stripped, lineOf } = source(file);
    const importMatch = /from\s+['"]([^'"]*(?:primitives\/Icon|\/Icon))['"]/.exec(stripped);
    const usages = [...stripped.matchAll(/<Icon\b[^>]*\bname\s*=/g)].map((m) => lineOf(m.index));
    if (importMatch) {
      const sampleLines = usages.slice(0, 8).join(', ');
      const detail = usages.length === 0
        ? `旧 Icon 包装仅类型导入：${importMatch[1]}（无 <Icon name> 用法）；改用 Lucide 组件类型/删除 IconName`
        : `旧 Icon 包装（import ${importMatch[1]}；<Icon name> 用法 ${usages.length} 处，行 ${sampleLines}${usages.length > 8 ? '…' : ''}）；改用 lucide-react 组件对象`;
      add('icon-wrapper', fileRel, lineOf(importMatch.index), detail);
    } else if (usages.length > 0) {
      add('icon-wrapper', fileRel, usages[0]!, `<Icon name> 用法 ${usages.length} 处（旧 Icon 包装 API）`);
    }
  }

  // 旧 IconName 集合：用于区分“旧图标名表”与“领域值→Lucide 组件映射”（后者不是字符串图标名表）。
  const legacyIconNames = new Set<string>();
  const legacyIconFile = join(CLIENT_SRC, 'primitives/Icon.tsx');
  if (existsSync(legacyIconFile)) {
    const typeMatch = /export type IconName\s*=([\s\S]*?);/.exec(stripComments(read(legacyIconFile)));
    if (typeMatch) for (const literal of typeMatch[1]!.matchAll(/'([^']+)'/g)) legacyIconNames.add(literal[1]!);
  }

  // 字符串图标名 / IconName（默认严格；白名单见文件头）
  for (const file of businessTs) {
    const fileRel = rel(file);
    if (ICON_NAME_ALLOWLIST.includes(fileRel)) continue;
    const { stripped, lineOf } = source(file);
    for (const match of stripped.matchAll(/\bIconName\b/g)) {
      add('icon-name', fileRel, lineOf(match.index), 'IconName（旧字符串图标类型）；不加入白名单，改用 lucide-react 组件对象');
    }
    for (const match of stripped.matchAll(/\bicon\s*:\s*['"][a-z0-9][a-z0-9-]*['"]/g)) {
      add('icon-name', fileRel, lineOf(match.index), `字符串图标名：${match[0].replace(/\s+/g, ' ')}`);
    }
    // 旧图标名 → *Icon 组件的映射（如 partIcons）：仅当映射键落在旧 IconName 集合中才判为旧字符串图标表；
    // 领域值（agent id、tool 名、status、node kind）到 Lucide 组件的映射是允许的领域映射。
    if (legacyIconNames.size > 0) {
      for (const match of stripped.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{/g)) {
        const name = match[1]!;
        if (!/icon/i.test(name) || name === 'icon') continue;
        const open = stripped.indexOf('{', match.index + match[0].length - 1);
        const close = open >= 0 ? findMatchingBrace(stripped, open) : -1;
        if (close < 0) continue;
        const entries = extractObjectKeys(stripped, open, close).filter((entry) => /^[A-Z][A-Za-z0-9]*Icon$/.test(entry.value.trim()));
        const legacyKeys = entries.filter((entry) => legacyIconNames.has(entry.key));
        if (legacyKeys.length >= 2) {
          add('icon-name', fileRel, lineOf(match.index), `旧图标名到组件的映射 ${name}（${legacyKeys.slice(0, 6).map((k) => k.key).join(', ')}…）；图标应按 Lucide 组件对象直接传递`);
        }
      }
    }
  }

  // Bootstrap Icons 残留（源码/入口；依赖与 package.json 在其他规则）
  const bootstrapScanFiles = [
    ...walk(CLIENT_SRC),
    ...walk(join(ROOT, 'apps/web/src')),
    ...walk(join(ROOT, 'apps/desktop/src')),
    ...walk(join(ROOT, 'apps/desktop/pages')),
  ].filter((file) => /\.(tsx|ts|css|html)$/.test(file));
  for (const file of bootstrapScanFiles) {
    const { raw, stripped, lineOf } = source(file);
    const text = /\.(tsx|ts)$/.test(file) ? stripped : raw;
    const byLine = new Map<number, Set<string>>();
    for (const match of text.matchAll(/bootstrap-icons|(?:\bbi\s+bi-|\bbi-\$\{)/g)) {
      const line = lineOf(match.index);
      if (!byLine.has(line)) byLine.set(line, new Set());
      byLine.get(line)!.add(match[0]);
    }
    for (const [line, tokens] of byLine) {
      add('bootstrap-icons', rel(file), line, `Bootstrap Icons 残留：${[...tokens].join(' / ')}`);
    }
  }
  for (const file of [...walk(join(ROOT, 'apps/web/src')), join(ROOT, 'apps/web/index.html')].filter((f) => existsSync(f))) {
    const text = read(file);
    if (/bootstrap-icons/.test(text)) add('bootstrap-icons', rel(file), 1, 'apps/web 入口仍引用 bootstrap-icons');
  }

  // 生成物 marker（CLI 转换后不应残留；全 src 扫描，参考路径不得出现在仓库）
  for (const file of clientTs) {
    const { stripped, lineOf } = source(file);
    for (const match of stripped.matchAll(/IconPlaceholder|@\/registry\//g)) {
      add('leftover-markers', rel(file), lineOf(match.index), `生成物残留：${match[0]}`);
    }
  }

  /* ----------------------- 6. Base UI 导入边界 ----------------------- */

  // 从已安装包的 exports 推导公共顶层路径；禁止 internals/esm/cjs/dist。
  const baseUiPkgPath = join(ROOT, 'node_modules/@base-ui/react/package.json');
  const baseUiPublic = new Set<string>();
  if (existsSync(baseUiPkgPath)) {
    try {
      const pkg = JSON.parse(read(baseUiPkgPath)) as { exports?: Record<string, unknown> };
      for (const key of Object.keys(pkg.exports ?? {})) {
        if (!key.startsWith('./')) continue;
        const sub = key.slice(2);
        if (!sub || sub.includes('/') || sub.includes('*') || sub === 'package.json' || sub === 'internals') continue;
        baseUiPublic.add(sub);
      }
    } catch {
      // 解析失败时退化为只做禁段检查，并在报告里注明
    }
  }
  const baseUiImportRe = /(?:from\s+|import\s*)['"](@base-ui\/react(?:\/[^'"]*)?)['"]/g;
  for (const file of clientTs) {
    const fileRel = rel(file);
    const isUi = fileRel.startsWith('packages/client/src/components/ui/');
    const { stripped, lineOf } = source(file);
    for (const match of stripped.matchAll(baseUiImportRe)) {
      const spec = match[1]!;
      const line = lineOf(match.index);
      if (!isUi) {
        add('base-ui-business', fileRel, line, `components/ui 之外不应直接依赖 Base UI：${spec}（通过 ui/patterns 组合）`);
        continue;
      }
      if (spec === '@base-ui/react') continue;
      if (/\/internals\/|\/(?:esm|cjs)\/|\/dist\//.test(spec)) {
        add('base-ui-public', fileRel, line, `禁止 Base UI 内部/构建路径：${spec}`);
        continue;
      }
      const sub = spec.slice('@base-ui/react/'.length);
      if (baseUiPublic.size > 0 && !baseUiPublic.has(sub)) {
        add('base-ui-public', fileRel, line, `不是 @base-ui/react 的公共顶层导出：${spec}`);
      }
    }
  }

  /* ------------------- 7. 原始颜色 / 间距 / dark: / 行内样式 ------------------- */

  const rawColorRe = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(|\boklch\s*\(/g;
  for (const file of businessTs) {
    const fileRel = rel(file);
    const { raw, stripped, lineOf } = source(file);

    for (const match of stripped.matchAll(rawColorRe)) {
      add('raw-color', fileRel, lineOf(match.index), `原始颜色值 ${match[0]}：${firstMatchDetail(raw.split('\n')[lineOf(match.index) - 1] ?? '', 80)}`);
    }
    for (const match of stripped.matchAll(/\bspace-[xy]-[^\s'"`]*/g)) {
      add('space-utils', fileRel, lineOf(match.index), `空间工具类 ${match[0]}；改用 flex + gap-*`);
    }
    for (const match of stripped.matchAll(/\bdark:(?:(?:[a-z-]+):)*(?:bg|text|border|ring|fill|stroke|from|via|to|shadow|outline|decoration|accent|caret|divide|placeholder)-[^\s'"\x60]+/g)) {
      add('dark-overrides', fileRel, lineOf(match.index), `手写 dark: 颜色覆盖 ${match[0]}；用语义 token 表达`);
    }
    for (const match of stripped.matchAll(/<style\b/g)) {
      add('style-element', fileRel, lineOf(match.index), '业务 TSX 内嵌 <style>；CSS 只能从 src/index.ts 的样式入口导入');
    }
  }

  // 行内样式：仅检查业务 TS/TSX（ui 由生成物控制；highlighter 除外）
  const inlineExcepted: string[] = [];
  const unresolvedStyle: string[] = [];
  const GEOMETRY_STYLE_KEYS = new Set([
    'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight',
    'top', 'left', 'right', 'bottom', 'inset', 'insetBlock', 'insetInline', 'insetBlockStart', 'insetBlockEnd', 'insetInlineStart', 'insetInlineEnd',
    'position', 'transform', 'transformOrigin', 'translate', 'rotate', 'scale', 'perspective', 'backfaceVisibility',
    'aspectRatio', 'gridTemplateColumns', 'gridTemplateRows', 'gridColumn', 'gridRow', 'gridColumnStart', 'gridColumnEnd', 'gridRowStart', 'gridRowEnd',
    'gridAutoFlow', 'gridAutoRows', 'gridAutoColumns', 'justifyItems', 'alignItems', 'justifyContent', 'alignContent', 'justifySelf', 'alignSelf', 'order',
    'zIndex', 'flexBasis', 'flexGrow', 'flexShrink', 'flexDirection', 'flexWrap',
    'overflow', 'overflowX', 'overflowY', 'pointerEvents',
    'strokeWidth', 'strokeDasharray', 'strokeDashoffset', 'strokeLinecap', 'strokeLinejoin', 'strokeMiterlimit', 'fillRule', 'clipRule', 'clipPath',
  ]);
  const SPACING_STYLE_KEYS = new Set([
    'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'marginInline', 'marginInlineStart', 'marginInlineEnd',
    'marginBlock', 'marginBlockStart', 'marginBlockEnd',
    'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'paddingInline', 'paddingInlineStart', 'paddingInlineEnd',
    'paddingBlock', 'paddingBlockStart', 'paddingBlockEnd', 'gap', 'rowGap', 'columnGap',
  ]);
  const TYPOGRAPHY_STYLE_KEYS = new Set([
    'font', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'fontVariantNumeric',
    'lineHeight', 'letterSpacing', 'wordSpacing', 'textDecoration', 'textDecorationLine', 'textDecorationStyle', 'textDecorationThickness', 'textDecorationColor',
    'textTransform', 'textAlign', 'textIndent', 'textOverflow', 'whiteSpace', 'overflowWrap', 'wordBreak', 'wordWrap', 'hyphens', 'verticalAlign', 'WebkitLineClamp', 'lineClamp',
  ]);
  const BORDER_STYLE_KEYS = new Set([
    'border', 'borderWidth', 'borderStyle', 'borderRadius', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius',
    'borderColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor',
    'boxShadow', 'outline', 'outlineWidth', 'outlineStyle', 'outlineOffset', 'outlineColor', 'boxSizing',
  ]);
  const COLOR_STYLE_KEYS = new Set(['color', 'background', 'backgroundColor', 'backgroundImage', 'fill', 'stroke', 'caretColor', 'accentColor']);
  const STATE_STYLE_KEYS = new Set(['opacity', 'visibility', 'display']);
  function classifyStyleKey(key: string): string {
    if (key.startsWith('--')) return 'allowed';
    if (GEOMETRY_STYLE_KEYS.has(key)) return 'allowed';
    if (SPACING_STYLE_KEYS.has(key)) return 'spacing';
    if (TYPOGRAPHY_STYLE_KEYS.has(key)) return 'typography';
    if (BORDER_STYLE_KEYS.has(key)) return 'border';
    if (COLOR_STYLE_KEYS.has(key)) return 'color';
    if (STATE_STYLE_KEYS.has(key)) return 'state';
    return 'other';
  }
  for (const file of businessTs) {
    const fileRel = rel(file);
    const { stripped, lineOf } = source(file);
    const exceptions = INLINE_STYLE_EXCEPTIONS[fileRel] ?? [];
    for (const match of stripped.matchAll(/(?<![.\w$])style\s*=\s*/g)) {
      let i = match.index + match[0].length;
      while (i < stripped.length && /\s/.test(stripped[i]!)) i++;
      if (stripped[i] !== '{') {
        // 非 JSX 赋值（例如 const style = ...）不在此规则内
        continue;
      }
      const exprClose = findMatchingBrace(stripped, i);
      if (exprClose < 0) continue;
      const exprStart = i + 1;
      const expr = stripped.slice(exprStart, exprClose);
      const trimmed = expr.trim();
      const styleLine = lineOf(match.index);
      const entries: { key: string; index: number; value: string; via?: string }[] = [];

      if (trimmed.startsWith('{')) {
        const open = exprStart + expr.indexOf('{');
        const close = findMatchingBrace(stripped, open);
        if (close > open) for (const entry of extractObjectKeys(stripped, open, close)) entries.push({ ...entry, index: entry.keyIndex });
      } else if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
        const resolved = resolveIdentifierObject(stripped, trimmed);
        if (resolved) {
          for (const entry of resolved.entries) entries.push({ key: entry.key, value: entry.value, index: entry.keyIndex, via: trimmed });
        } else {
          unresolvedStyle.push(`${fileRel}:${styleLine} style={${trimmed}}（非字面量/未能静态解析；人工复核，或属 React Flow 运行期样式例外）`);
          note('unresolved-style', fileRel, styleLine, `style={${trimmed}} 无法静态解析；由人工复核/画布运行期样式处理`);
        }
      } else {
        // 其他表达式：尝试找出其中的对象字面量
        let found = false;
        for (let k = exprStart; k < exprClose; k++) {
          if (stripped[k] !== '{') continue;
          const c = findMatchingBrace(stripped, k);
          if (c < 0 || c > exprClose) continue;
          const parsed = extractObjectKeys(stripped, k, c);
          if (parsed.length > 0) {
            found = true;
            for (const entry of parsed) entries.push({ ...entry, index: entry.keyIndex });
            k = c;
          }
        }
        if (!found) {
          unresolvedStyle.push(`${fileRel}:${styleLine} style={${firstMatchDetail(trimmed, 60)}}（无法静态解析）`);
          note('unresolved-style', fileRel, styleLine, `style 表达式无法静态解析：${firstMatchDetail(trimmed, 60)}`);
        }
      }

      for (const entry of entries) {
        const category = classifyStyleKey(entry.key);
        if (category === 'allowed') continue;
        if (exceptions.includes(entry.key)) {
          const token = `${fileRel}:${entry.key}`;
          if (!inlineExcepted.includes(token)) inlineExcepted.push(token);
          continue;
        }
        const line = entry.index >= 0 ? lineOf(entry.index) : styleLine;
        const via = entry.via ? `（via style={${entry.via}}）` : '';
        add('inline-style', fileRel, line, `行内样式 ${category}：${entry.key}${entry.value ? ` = ${firstMatchDetail(entry.value, 36)}` : ''}${via}；改用工具类/语义 token 或列入 INLINE_STYLE_EXCEPTIONS`);
      }
    }
  }

  /* ----------------------- 8. components 依赖方向 ----------------------- */

  const businessDirRe = /^@\/(projects|run|approval|library|workflow|desktop|conversation)(?:\/|$)/;
  const allowedPatternExternal = new Set(['react', 'react-dom', 'lucide-react', 'cn', 'class-variance-authority']);
  for (const file of clientTs) {
    const fileRel = rel(file);
    const isUi = fileRel.startsWith('packages/client/src/components/ui/');
    const isPattern = fileRel.startsWith('packages/client/src/components/patterns/');
    if (!isUi && !isPattern) continue;
    const { stripped, lineOf } = source(file);
    const dir = isUi ? UI_DIR : PATTERNS_DIR;
    for (const match of stripped.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)) {
      const spec = match[1]!;
      const line = lineOf(match.index);
      if (businessDirRe.test(spec)) {
        add(isUi ? 'ui-domain' : 'patterns-domain', fileRel, line, `${isUi ? 'ui' : 'patterns'} 不应导入业务领域：${spec}`);
        continue;
      }
      if (isUi) {
        if (spec.startsWith('@/components/patterns')) add('ui-domain', fileRel, line, `基础组件不应依赖 patterns：${spec}`);
        else if (spec.startsWith('@/') && !/^@\/(?:components\/ui|lib|hooks)(?:\/|$)/.test(spec)) {
          add('ui-domain', fileRel, line, `ui 只允许依赖 ui 自身 / @/lib / @/hooks：${spec}`);
        } else if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          if (!toPosix(relative(ROOT, resolved)).startsWith('packages/client/src/components/ui')) {
            add('ui-domain', fileRel, line, `ui 内相对导入不应逃出 ui 目录：${spec}`);
          }
        }
      } else {
        if (spec.startsWith('@/')) {
          if (!/^@\/(?:components\/ui|lib|hooks)(?:\/|$)/.test(spec)) {
            add('patterns-imports', fileRel, line, `patterns 只依赖 ui/lib/hooks，实际导入 ${spec}`);
          }
        } else if (spec.startsWith('.')) {
          const resolved = toPosix(relative(ROOT, resolve(dirname(file), spec)));
          if (!resolved.startsWith('packages/client/src/components/patterns/')) {
            add('patterns-domain', fileRel, line, `patterns 内相对导入逃出 patterns 目录：${spec}`);
          }
        } else if (!allowedPatternExternal.has(spec)) {
          add('patterns-imports', fileRel, line, `patterns 直接依赖了基础库之外的外部包：${spec}`);
        }
      }
    }
  }

  /* ----------------------- 9. 过程滚动与聊天原语 ----------------------- */

  const resizeObservers: string[] = [];
  const scrollIntoView: string[] = [];
  for (const file of processTs) {
    const fileRel = rel(file);
    const { stripped, raw, lineOf } = source(file);
    const scrollKinds: { re: RegExp; kind: string }[] = [
      { re: /\bonScroll\s*=/g, kind: 'onScroll 属性' },
      { re: /addEventListener\s*\(\s*['"]scroll['"]/g, kind: "addEventListener('scroll')" },
      { re: /\bIntersectionObserver\b/g, kind: 'IntersectionObserver（可见性跟随）' },
      { re: /\bscrollTop\b/g, kind: '手工读写 scrollTop' },
      { re: /\b(?:useStickToBottom|stickToBottom)\b/g, kind: '手写 stick-to-bottom' },
    ];
    let hasScrollSignal = false;
    for (const { re, kind } of scrollKinds) {
      for (const match of stripped.matchAll(re)) {
        hasScrollSignal = true;
        add('scroll-follow', fileRel, lineOf(match.index), `${kind}；改用 MessageScroller 的锚定/跟随/可见性 Hook`);
      }
    }
    for (const match of stripped.matchAll(/\bResizeObserver\b/g)) {
      const line = lineOf(match.index);
      resizeObservers.push(`${fileRel}:${line}`);
      const allowlisted = RESIZE_OBSERVER_MEASUREMENT_ALLOWLIST.includes(fileRel);
      if (allowlisted && !hasScrollSignal) {
        // 仅 CollapsibleText 的行数溢出测量可保留，且不得伴随跟随信号
        note('resize-observer-measurement', fileRel, line, '行数溢出测量（测量 allowlist；非滚动跟随，保留）');
      } else if (allowlisted && hasScrollSignal) {
        add('scroll-follow', fileRel, line, '该文件在测量 white list 中，但同文件含 onScroll/scrollTop/scroll 监听：测量例外不得用于滚动跟随');
      } else {
        add('scroll-follow', fileRel, line, '未列入测量白名单的 ResizeObserver；过程跟随/步骤折叠应改用 MessageScroller/Trace（仅 run/CollapsibleText.tsx 允许测量型）');
      }
    }
    for (const match of stripped.matchAll(/\bscrollIntoView\b/g)) {
      scrollIntoView.push(`${fileRel}:${lineOf(match.index)}`);
    }
  }

  // 过程/团队消息应使用 MessageScroller 组合；若消息容器抽到 components/patterns，
  // 业务文件导入该 pattern 也算满足（pattern 自身必须含 MessageScroller）。
  const usesMessageScroller = (file: string, seen = new Set<string>()): boolean => {
    if (seen.has(file)) return false;
    seen.add(file);
    const { stripped } = source(file);
    if (/\bMessageScroller\b/.test(stripped)) return true;
    // Follow both shared patterns (@/components/patterns/*) and local modules (e.g.
    // TeamWorkspace delegates message rendering to ./TeamInspector's TeamMessageList).
    for (const match of stripped.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1]!;
      const base = spec.startsWith('@/')
        ? join(CLIENT_SRC, spec.slice(2))
        : spec.startsWith('.')
          ? resolve(dirname(file), spec)
          : '';
      if (!base) continue;
      const candidates = [`${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts')];
      for (const candidate of candidates) {
        if (existsSync(candidate) && usesMessageScroller(candidate, seen)) return true;
      }
    }
    return false;
  };
  for (const expected of ['run/ProcessView.tsx', 'run/TeamWorkspace.tsx']) {
    const fileRel = `packages/client/src/${expected}`;
    const full = join(ROOT, fileRel);
    if (!existsSync(full)) continue;
    if (!usesMessageScroller(full)) {
      add('process-messagescroller', fileRel, 1, '过程/团队消息未使用 MessageScroller 组合（MessageScrollerProvider/Root/Viewport/Content/Item）');
    }
  }
  const runFiles = clientTs.filter((file) => rel(file).startsWith('packages/client/src/run/'));
  if (runFiles.length > 0 && !runFiles.some((file) => usesMessageScroller(file))) {
    add('process-messagescroller', 'packages/client/src/run', 1, 'run/ 下没有任何 MessageScroller 使用；节点过程与团队消息应改用聊天原语');
  }

  /* ----------------------- 10. 旧 CSS 变量引用 ----------------------- */

  const oldVarRefRe = new RegExp(
    `var\\(\\s*--(?:legacy-[\\w-]+|paper|surface(?:-[\\w-]+)?|ink(?:-[\\w-]+)?|line|line-strong|amber(?:-[\\w-]+)?|ok|danger(?:-[\\w-]+)?|folder|field|shadow-card|ease|mono)\\s*[,)]`,
    'g',
  );
  for (const file of businessTs) {
    const { stripped, lineOf } = source(file);
    for (const match of stripped.matchAll(oldVarRefRe)) {
      add('old-vars-business', rel(file), lineOf(match.index), `仍引用旧 CSS 变量 ${match[0]}；改用语义 token（primary/muted/warning/…）`);
    }
  }

  /* ----------------------- 11. Web 入口与 CSP ----------------------- */

  const indexHtmlPath = join(ROOT, 'apps/web/index.html');
  if (existsSync(indexHtmlPath)) {
    const html = read(indexHtmlPath).replace(/<!--[\s\S]*?-->/g, '');
    if (/<style\b/i.test(html)) add('web-csp', 'apps/web/index.html', 1, 'index.html 含内联 <style>；样式应走外置 CSS');
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = match[1] ?? '';
      const body = (match[2] ?? '').trim();
      if (!/\bsrc\s*=/.test(attrs) || body.length > 0) {
        add('web-csp', 'apps/web/index.html', 1, 'index.html 含内联 <script>；首屏外观脚本应保持外置 appearance.js（Vite 插件注入）');
      }
    }
    if (/bootstrap-icons/i.test(html)) add('web-csp', 'apps/web/index.html', 1, 'index.html 仍引用 bootstrap-icons');
  } else {
    add('web-csp', 'apps/web/index.html', 1, '缺少 apps/web/index.html');
  }
  const viteConfigPath = join(ROOT, 'vite.config.ts');
  if (existsSync(viteConfigPath)) {
    const viteText = read(viteConfigPath);
    const emitsExternal = /fileName:\s*['"]appearance\.js['"]/.test(viteText) && /src:\s*['"]\/appearance\.js['"]/.test(viteText);
    if (!emitsExternal) add('web-csp', 'vite.config.ts', 1, '未保持 appearance.js 外置注入（需 fileName: appearance.js + src: /appearance.js；CSP 不放宽）');
  } else {
    add('web-csp', 'vite.config.ts', 1, '缺少 vite.config.ts');
  }
  const cspScriptErrors = (policy: string): string[] => {
    const directives = new Map<string, string[]>();
    for (const part of policy.split(';')) {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length > 0) directives.set(tokens[0]!.toLowerCase(), tokens.slice(1));
    }
    const scriptSrc = directives.get('script-src') ?? directives.get('default-src') ?? [];
    const errors: string[] = [];
    if (!scriptSrc.includes("'self'")) errors.push("script-src 缺少 'self'");
    const loosened = scriptSrc.filter((token) => token === "'unsafe-inline'" || token === "'unsafe-eval'" || token === '*' || /^https?:/i.test(token) || token === 'data:');
    if (loosened.length > 0) errors.push(`script-src 被放宽：${loosened.join(' ')}`);
    return errors;
  };
  const protocolPath = join(ROOT, 'apps/desktop/src/main/app-protocol.ts');
  if (existsSync(protocolPath)) {
    const text = read(protocolPath);
    const block = /APP_CONTENT_SECURITY_POLICY\s*=\s*\[([\s\S]*?)\]\.join\(/.exec(text);
    if (!block) {
      add('web-csp', 'apps/desktop/src/main/app-protocol.ts', 1, '未找到 APP_CONTENT_SECURITY_POLICY；无法校验 CSP 未放宽');
    } else {
      const policy = [...block[1]!.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? '').join('; ');
      const errors = cspScriptErrors(policy);
      if (!/default-src\s+'none'/.test(policy)) errors.push("default-src 不是 'none'");
      if (!/style-src\s+'self'\s+'unsafe-inline'/.test(policy)) errors.push("style-src 不再保持既有 'self' 'unsafe-inline' 口径（新增/放宽需说明）");
      if (errors.length > 0) add('web-csp', 'apps/desktop/src/main/app-protocol.ts', 1, `CSP 被放宽：${errors.join('；')}`);
    }
  } else {
    add('web-csp', 'apps/desktop/src/main/app-protocol.ts', 1, '缺少桌面 app-protocol CSP 定义；无法校验未放宽');
  }
  const desktopPagesDir = join(ROOT, 'apps/desktop/pages');
  for (const file of walk(desktopPagesDir).filter((f) => f.endsWith('.html'))) {
    const html = read(file).replace(/<!--[\s\S]*?-->/g, '');
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = match[1] ?? '';
      const body = (match[2] ?? '').trim();
      if (!/\bsrc\s*=/.test(attrs) || body.length > 0) {
        add('web-csp', rel(file), 1, '桌面页面含内联 <script>；CSP script-src 为 self，应保持外置脚本');
      }
    }
    const meta = /<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i.exec(html);
    if (meta) {
      const content = /content=(["'])([\s\S]*?)\1/i.exec(meta[0]);
      if (content) {
        const errors = cspScriptErrors(content[2]!);
        if (errors.length > 0) add('web-csp', rel(file), 1, `桌面页面 CSP 被放宽：${errors.join('；')}`);
      }
    }
  }

  /* ----------------------- 12. 补充事实（报告用） ----------------------- */

  // 自定义变量若指向旧样式或重叠语义，应迁到三份样式文件或改用语义 token/工具类
  const legacyVarDefs = new Map<string, Set<string>>();
  const allowedCssText = REQUIRED_FINAL_CSS.filter((file) => existsSync(join(ROOT, file)))
    .map((file) => read(join(ROOT, file)))
    .join('\n');
  for (const file of oldCssFiles) {
    const text = read(join(ROOT, file));
    for (const match of text.matchAll(/--([\w-]+)\s*:/g)) {
      const name = match[1]!;
      if (!legacyVarDefs.has(name)) legacyVarDefs.set(name, new Set());
      legacyVarDefs.get(name)!.add(file);
    }
  }
  const tsxVarRefs = new Set<string>();
  for (const file of businessTs) {
    for (const match of source(file).stripped.matchAll(/var\(\s*--([\w-]+)/g)) tsxVarRefs.add(match[1]!);
  }
  const legacyVarsUsedByTsx = [...tsxVarRefs]
    .filter((name) => legacyVarDefs.has(name) && !new RegExp(`--${escapeRegExp(name)}\\s*:`).test(allowedCssText))
    .sort()
    .map((name) => `--${name}（定义于 ${[...legacyVarDefs.get(name)!].join(', ')}）`);

  // 构建产物里的 Bootstrap 残留（源码之外；重新构建后仍存在说明清理不完整）
  const buildArtifactsWithBootstrap: string[] = [];
  for (const dir of [join(ROOT, 'dist'), join(ROOT, 'apps/desktop/.desktop-build')]) {
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      if (!/\.(css|html|json)$/.test(file)) continue;
      try {
        if (/bootstrap-icons/.test(read(file))) buildArtifactsWithBootstrap.push(rel(file));
      } catch {
        // 忽略不可读的大文件
      }
    }
  }

  return {
    violations,
    notes,
    facts: {
      cssFiles,
      oldCssFiles,
      missingFinalCss,
      oldPrimitives,
      panelAdapterStatus,
      inlineExcepted,
      unresolvedStyle,
      resizeObservers,
      scrollIntoView,
      legacyVarsUsedByTsx,
      buildArtifactsWithBootstrap,
      oldVarDefinitions,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 对象字面量/样式解析辅助                                                    */
/* -------------------------------------------------------------------------- */

function findMatchingBrace(source: string, openIndex: number): number {
  if (source[openIndex] !== '{') return -1;
  let depth = 0;
  let i = openIndex;
  while (i < source.length) {
    const c = source[i]!;
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

type ObjectEntry = { key: string; value: string; keyIndex: number };

function extractObjectKeys(source: string, openIndex: number, closeIndex: number): ObjectEntry[] {
  const entries: ObjectEntry[] = [];
  let depth = 0;
  let segmentStart = openIndex + 1;
  const segments: { start: number; end: number }[] = [];
  for (let i = openIndex + 1; i < closeIndex; i++) {
    const c = source[i]!;
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      while (i < closeIndex) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        i++;
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      segments.push({ start: segmentStart, end: i });
      segmentStart = i + 1;
    }
  }
  segments.push({ start: segmentStart, end: closeIndex });

  for (const segment of segments) {
    let start = segment.start;
    let end = segment.end;
    while (start < end && /\s/.test(source[start]!)) start++;
    while (end > start && /\s/.test(source[end - 1]!)) end--;
    if (start >= end) continue;
    const text = source.slice(start, end);
    if (text.startsWith('...')) continue;
    // 找顶层冒号
    let colon = -1;
    let d = 0;
    for (let i = start; i < end; i++) {
      const c = source[i]!;
      if (c === "'" || c === '"' || c === '`') {
        const quote = c;
        i++;
        while (i < end) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === quote) break;
          i++;
        }
        continue;
      }
      if (c === '(' || c === '[' || c === '{') d++;
      else if (c === ')' || c === ']' || c === '}') d--;
      else if (c === ':' && d === 0) {
        colon = i;
        break;
      }
    }
    if (colon < 0) {
      // 简写属性（如 style={{ width }}）：按标识符处理
      if (/^[A-Za-z_$][\w$]*$/.test(text)) entries.push({ key: text, value: '', keyIndex: start });
      continue;
    }
    let key = source.slice(start, colon).trim();
    if ((key.startsWith("'") && key.endsWith("'")) || (key.startsWith('"') && key.endsWith('"'))) key = key.slice(1, -1);
    if (!key) continue;
    entries.push({ key, value: source.slice(colon + 1, end).trim(), keyIndex: start });
  }
  return entries;
}

/** 解析 `style={identifier}` 的本地 const/let/var 对象字面量（如 ProcessView 的 spacing）。 */
function resolveIdentifierObject(source: string, name: string): { entries: ObjectEntry[] } | null {
  const re = new RegExp(`(?:const|let|var)\\s+${escapeRegExp(name)}\\b[^=]*=`);
  const match = re.exec(source);
  if (!match) return null;
  const from = match.index + match[0].length;
  // 只在该声明到下一个分号之间找第一个对象字面量
  let end = source.indexOf(';', from);
  if (end < 0 || end - from > 1200) end = Math.min(source.length, from + 1200);
  for (let i = from; i < end; i++) {
    const c = source[i]!;
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      while (i < end) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        i++;
      }
      continue;
    }
    if (c === '{') {
      const close = findMatchingBrace(source, i);
      if (close < 0 || close > end) return null;
      return { entries: extractObjectKeys(source, i, close) };
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* 汇总与格式                                                                 */
/* -------------------------------------------------------------------------- */

let cachedScan: ScanResult | undefined;
function collectAll(): ScanResult {
  cachedScan ??= scan();
  return cachedScan;
}

function formatViolation(violation: Violation, withRule = true): string {
  const prefix = withRule ? `[${violation.rule}] ` : '';
  return `${prefix}${violation.file}:${violation.line} — ${violation.detail}`;
}

function expectNoViolations(rules: RuleId[], label: string): void {
  const result = collectAll();
  const list = result.violations
    .filter((violation) => rules.includes(violation.rule))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const sample = list.slice(0, 40).map((violation) => formatViolation(violation)).join('\n');
  const more = list.length > 40 ? `\n… 其余 ${list.length - 40} 处见 .cache/work/frontend-conventions-violations.md（--report 生成）` : '';
  assert.equal(
    list.length,
    0,
    `${label}（共 ${list.length} 处，违规明细）：\n${sample}${more}`,
  );
}

/* -------------------------------------------------------------------------- */
/* 测试                                                                       */
/* -------------------------------------------------------------------------- */

test('CSS 只有一个入口且只保留 app/react-flow/markdown', () => {
  expectNoViolations(['css-files', 'css-required', 'app-css-imports', 'css-imports'], 'CSS 约束不满足');
});

test('app.css 不再含旧别名/旧变量', () => {
  expectNoViolations(['app-css-old-vars'], 'app.css 旧变量未清理');
});

test('依赖边界：禁用包未引入，运行所需包保留', () => {
  expectNoViolations(['deps-banned', 'deps-required', 'banned-imports'], '依赖边界不满足');
});

test('旧原语/旧文件不恢复，面板引擎只保留一套并按要求清理薄封装', () => {
  expectNoViolations(['removed-files', 'primitives-gone', 'removed-symbols', 'panel-engine'], '旧原语/面板引擎约束不满足');
});

test('业务代码不再使用原生 dialog/select/details/summary 与 confirm()', () => {
  expectNoViolations(['native-controls', 'native-confirm'], '原生控件/确认框仍存在');
});

test('图标：无旧 Icon 包装、无字符串图标表、无 Bootstrap 残留、无生成 marker', () => {
  expectNoViolations(['icon-wrapper', 'icon-name', 'bootstrap-icons', 'leftover-markers'], '图标/Bootstrap/marker 约束不满足');
});

test('Base UI 只在 components/ui 使用公共顶层路径', () => {
  expectNoViolations(['base-ui-business', 'base-ui-public'], 'Base UI 导入边界不满足');
});

test('颜色、间距、dark: 覆盖、行内样式与内嵌 style 受控', () => {
  expectNoViolations(['raw-color', 'space-utils', 'dark-overrides', 'inline-style', 'style-element'], '样式约定不满足');
});

test('components/ui 与 patterns 不依赖业务领域，patterns 只依赖 ui/lib/hooks', () => {
  expectNoViolations(['ui-domain', 'patterns-domain', 'patterns-imports'], '组件目录依赖方向不满足');
});

test('过程/团队消息：无手写滚动跟随，ProcessView/TeamWorkspace 使用 MessageScroller', () => {
  expectNoViolations(['scroll-follow', 'process-messagescroller'], '过程滚动/消息原语约束不满足');
});

test('业务代码不引用旧 CSS 变量（--legacy-*/--paper/--surface/--ink/--ease 等）', () => {
  expectNoViolations(['old-vars-business'], '旧 CSS 变量引用仍存在');
});

test('Web 入口无内联 script/style，appearance 外置，CSP script-src 不放宽', () => {
  expectNoViolations(['web-csp'], 'Web 入口/CSP 约束不满足');
});

/* -------------------------------------------------------------------------- */
/* 报告模式（--report）：只读扫描并写违规清单，不运行断言                      */
/* -------------------------------------------------------------------------- */

function buildReport(result: ScanResult): string {
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  let branch = '';
  let head = '';
  let dirty = '';
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean).length.toString();
  } catch {
    // git 不可用时不阻塞报告
  }
  const byRule = new Map<RuleId, Violation[]>();
  for (const violation of result.violations) {
    if (!byRule.has(violation.rule)) byRule.set(violation.rule, []);
    byRule.get(violation.rule)!.push(violation);
  }
  for (const list of byRule.values()) list.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const passed = RULES.filter((rule) => (byRule.get(rule.id)?.length ?? 0) === 0).length;
  const lines: string[] = [];

  lines.push('# 前端静态约定检查 · 当前违规清单');
  lines.push('');
  lines.push(`- 生成时间：${stamp}（本地时间）；工作区快照，改动后请重跑。`);
  lines.push(`- 仓库根：\`${ROOT}\``);
  if (branch) lines.push(`- 分支 / HEAD：\`${branch}\` @ \`${head}\`；工作树改动 ${dirty} 项`);
  lines.push(`- 测试文件：\`${rel(fileURLToPath(import.meta.url))}\`（落库位置：\`packages/client/tests/frontend-conventions.test.ts\`）`);
  lines.push('- 依据：`.agents/skills/shadcn/rules/*`、`docs/guides/ui-system.md` 与前端决策笔记。');
  lines.push(`- 规则总数 ${RULES.length}；当前通过 ${passed}，未通过 ${RULES.length - passed}；违规合计 ${result.violations.length} 处。`);
  lines.push('');
  lines.push('## 规则总览');
  lines.push('');
  lines.push('| 规则 | 说明 | 当前 | 状态 |');
  lines.push('| --- | --- | ---: | --- |');
  for (const rule of RULES) {
    const count = byRule.get(rule.id)?.length ?? 0;
    lines.push(`| \`${rule.id}\` | ${rule.title}：${rule.expectation} | ${count} | ${count === 0 ? 'PASS' : 'FAIL'} |`);
  }
  lines.push('');
  lines.push('## 判定口径与例外');
  lines.push('');
  lines.push('- **运行**：本文件位于 `packages/client/tests/frontend-conventions.test.ts`，`npm test` 的 `packages/*/tests/*.test.ts` 会收集它；根定位使用 `fileURLToPath(new URL(\'../../../\', import.meta.url))`，也可用 `WEAVE_REPO_ROOT` 指定仓库根。');
  lines.push('- **面板尺寸**：`KEEP_THIN_PANEL_ADAPTERS` 默认 `false`，只保留 `layout/usePanelResize.ts` 与 `layout/PanelSeparator.tsx`；旧的薄封装不恢复，开关仅作应急。');
  lines.push('- **字符串图标名**：`ICON_NAME_ALLOWLIST = [' + ICON_NAME_ALLOWLIST.map((f) => '`' + f + '`').join(', ') + ']` 保持为空；统一使用 Lucide 组件对象。');
  lines.push('- **行内样式**：`INLINE_STYLE_EXCEPTIONS` 当前为 ' + (Object.keys(INLINE_STYLE_EXCEPTIONS).length ? Object.entries(INLINE_STYLE_EXCEPTIONS).map(([file, keys]) => '`' + file + '`（' + keys.join(', ') + '）').join('；') : '空') + '；业务 TSX 只允许几何值与 CSS 自定义属性，值仍受 `raw-color` 与 `old-vars-business` 约束。');
  lines.push('- **旧原语与最终 CSS**：`primitives/`、`useModalDialog` 与旧页面 CSS 已删除；`CopyButton` 在 `patterns/copy-button.tsx`，`JsonField` 在 `patterns/json-field.tsx`，`MarkdownText` 在 `lib/markdown-text.tsx`；只保留 `styles/{app,react-flow,markdown}.css`。');
  lines.push('- **ResizeObserver**：`run/approval/conversation` 中只允许 `RESIZE_OBSERVER_MEASUREMENT_ALLOWLIST`（当前仅 `run/CollapsibleText.tsx` 的行数溢出测量），且该文件不得含 `onScroll=`/`scrollTop`/`scroll` 监听等跟随信号；其他跟随一律违规。');
  lines.push('- **原生 confirm**：`DirectoryDialog.tsx` 的 `function confirm()` 是本地选择确认函数，不算原生 `confirm()`；`window.confirm(` 始终禁止。');
  lines.push('- **`@base-ui/react` 公共路径**：从已安装包 `package.json` 的 exports 推导顶层可用导出；`internals`/`esm`/`cjs`/`dist` 一律禁止。');
  lines.push('- **CSP**：`script-src` 必须保持 `\'self\'` 且无 `unsafe-inline`/`unsafe-eval`/`*`/远程源；桌面 `app-protocol` 的 `style-src \'self\' \'unsafe-inline\'` 是既有口径（React 内联样式），不新增放宽。`apps/web/index.html` 不允许内联 script/style，`appearance.js` 必须由 Vite 以外部资源注入；校验依赖 `vite.config.ts` 中 `fileName: \'appearance.js\'` 与 `src: \'/appearance.js\'` 的字面写法。');
  lines.push('- **未覆盖的边界**（由行为测试/人工检查承担）：Tabs 的 `keepMounted` 与隐藏不可聚焦、Dialog 关闭拦截/焦点归还、Toast 层叠与计时、`z-50` 不手加到浮层调用处、`useIsMobile` 断点对齐（当前 1101）、Toast/Tooltip Provider 稳定性、`components/patterns` 只收出现两次以上的组合等。');
  lines.push('');
  lines.push('## 违规明细');
  lines.push('');
  let any = false;
  for (const rule of RULES) {
    const list = byRule.get(rule.id) ?? [];
    if (list.length === 0) continue;
    any = true;
    lines.push(`### \`${rule.id}\` — ${rule.title}（${list.length} 处）`);
    lines.push('');
    lines.push(`目标：${rule.expectation}`);
    lines.push('');
    for (const violation of list) {
      lines.push(`- \`${violation.file}:${violation.line}\` — ${violation.detail}`);
    }
    lines.push('');
  }
  if (!any) {
    lines.push('无违规。');
    lines.push('');
  }

  lines.push('## 判定口径与例外');
  lines.push('');
  lines.push('1. **字符串图标名（`icon-name`）**：`ICON_NAME_ALLOWLIST` 保持为空。图标统一使用 Lucide 组件对象；领域值（agent id、tool 名、status、node kind）到 Lucide 组件的映射不属于旧图标名表。');
  const iconCandidates = [...new Set((byRule.get('icon-name') ?? []).map((violation) => violation.file))];
  if (iconCandidates.length > 0) {
    lines.push(`   - 当前命中文件：${iconCandidates.map((f) => '`' + f + '`').join('、')}。`);
  }
  lines.push('2. **面板尺寸**：只保留 `layout/usePanelResize.ts` 与 `layout/PanelSeparator.tsx`；`KEEP_THIN_PANEL_ADAPTERS` 仅作应急，默认 `false`。分隔条视觉由 `PanelSeparator` 的工具类承担，`tasks-panel-resize` / `studio-height-resize` 仅作为测试与样式钩子保留。');
  lines.push('3. **行内样式**：`INLINE_STYLE_EXCEPTIONS` 当前为空；业务 TSX 只允许几何值与 CSS 自定义属性，React Flow 的运行期数据样式须使用语义变量。`Canvas.tsx` 的 `style={style}` 透传按运行期几何/连线人工复核。');
  lines.push('4. **旧原语与样式去向**：`primitives/` 目录与 `useModalDialog` 已删除；`CopyButton` 在 `components/patterns/copy-button.tsx`，`JsonField` 在 `components/patterns/json-field.tsx`，`MarkdownText` 在 `lib/markdown-text.tsx`；旧 `markdown-text.css` / `code.css` 已合并进 `styles/markdown.css`。');
  lines.push(`5. **三份样式文件**：\`react-flow.css\` ${existsSync(join(CLIENT_SRC, 'styles/react-flow.css')) ? '存在' : '缺失'}；\`app.css\` ${/@import\s+['"]\.\/react-flow\.css['"]/.test(existsSync(join(CLIENT_SRC, 'styles/app.css')) ? read(join(CLIENT_SRC, 'styles/app.css')) : '') ? '已引入' : '未引入'} \`react-flow.css\`；\`markdown.css\` ${existsSync(join(CLIENT_SRC, 'styles/markdown.css')) ? '存在' : '缺失'}。调整样式划分时同步更新 REQUIRED_FINAL_CSS 与文档。`);
  const oldVarFiles = [...new Set((byRule.get('old-vars-business') ?? []).map((violation) => violation.file))];
  const darkFiles = [...new Set((byRule.get('dark-overrides') ?? []).map((violation) => violation.file))];
  lines.push(`6. **旧变量与 dark: 覆盖**：业务 TSX 旧变量引用当前命中文件：${oldVarFiles.length ? oldVarFiles.map((f) => '`' + f + '`').join('、') : '无'}；\`dark:\` 颜色覆盖当前命中：${darkFiles.length ? darkFiles.map((f) => '`' + f + '`').join('、') : '无'}。改用语义 token 或组件变体，不加入白名单。`);
  const nativeFiles = [...new Set((byRule.get('native-controls') ?? []).map((violation) => violation.file))];
  const teamNeedsScroller = (byRule.get('process-messagescroller') ?? []).some((violation) => violation.file.endsWith('run/TeamWorkspace.tsx'));
  lines.push(`7. **过程与团队消息**：\`run/TeamWorkspace.tsx\` 的 MessageScroller ${teamNeedsScroller ? '未通过局部模块或组合接入' : '已接入'}；原生控件命中文件：${nativeFiles.length ? nativeFiles.map((f) => '`' + f + '`').join('、') : '无'}。`);
  lines.push('');

  lines.push('## 补充观察（不计入测试失败，供清理参考）');
  lines.push('');
  lines.push(`- **当前全部 CSS（${result.facts.cssFiles.length}）**：${result.facts.cssFiles.map((f) => '`' + f + '`').join('、')}。`);
  lines.push(`- **旧 CSS 文件（${result.facts.oldCssFiles.length}）**：${result.facts.oldCssFiles.map((f) => '`' + f.replace('packages/client/src/', '') + '`').join('、')}。`);
  lines.push(`- **缺失的最终样式**：${result.facts.missingFinalCss.length ? result.facts.missingFinalCss.map((f) => '`' + f + '`').join('、') : '无'}。`);
  lines.push(`- **旧 primitives 文件**：${result.facts.oldPrimitives.length ? result.facts.oldPrimitives.map((f) => '`' + f + '`').join('、') : '无'}。`);
  lines.push(`- **当前行内样式例外（已放行）**：${result.facts.inlineExcepted.length ? result.facts.inlineExcepted.map((f) => '`' + f + '`').join('、') : '无'}。`);
  lines.push(`- **无法静态解析的 \`style={...}\`**：${result.facts.unresolvedStyle.length ? result.facts.unresolvedStyle.map((s) => '`' + s + '`').join('、') : '无'}。`);
  lines.push(`- **run/approval/conversation 中的 ResizeObserver**：${result.facts.resizeObservers.length ? result.facts.resizeObservers.map((s) => '`' + s + '`').join('、') : '无'}。仅 \`${[...RESIZE_OBSERVER_MEASUREMENT_ALLOWLIST].join('`、`')}\` 的行数溢出测量可保留（且不得伴随跟随信号）；其他文件的 ResizeObserver 计入 \`scroll-follow\` 违规。`);
  lines.push(`- **run/approval/conversation 中的 scrollIntoView**：${result.facts.scrollIntoView.length ? result.facts.scrollIntoView.map((s) => '`' + s + '`').join('、') : '无'}（用于展开/焦点定位，不是滚动跟随；本测试不禁止）。`);
  lines.push(`- **仅定义在旧 CSS、但被 TSX 引用的自定义变量**：${result.facts.legacyVarsUsedByTsx.length ? result.facts.legacyVarsUsedByTsx.map((s) => '`' + s + '`').join('、') : '无'}。这些不是旧语义别名，但旧 CSS 删除后必须迁到 \`app.css\`/\`react-flow.css\` 或改用语义 token/工具类。`);
  lines.push(`- **app.css 中的旧兼容别名定义（${result.facts.oldVarDefinitions.length}）**：${result.facts.oldVarDefinitions.slice(0, 30).map((s) => '`' + s + '`').join('、')}${result.facts.oldVarDefinitions.length > 30 ? ' …' : ''}。`);
  lines.push(`- **构建产物中的 Bootstrap 残留**：${result.facts.buildArtifactsWithBootstrap.length ? result.facts.buildArtifactsWithBootstrap.map((f) => '`' + f + '`').join('、') : '无'}（\`dist/\`、\`apps/desktop/.desktop-build/\` 为构建产物；重新构建后仍存在说明源码或依赖未清理干净）。`);
  lines.push(`- **根/客户端 package-lock 中的 bootstrap-icons**：依赖从 package.json 移除后应同步更新 lockfile；残留条目不算源码违规但应清理。`);
  lines.push(`- **patterns 现状**：${patternFiles.map((f) => '`' + rel(f) + '`').join('、') || '无'}。`);
  lines.push('');
  lines.push('## 复现');
  lines.push('');
  lines.push('```bash');
  lines.push('cd /home/grass/Desktop/agent-workflow');
  lines.push('# 运行测试（失败信息即违规项）');
  lines.push('# 只读扫描并重写本报告');
  lines.push('node --import tsx packages/client/tests/frontend-conventions.test.ts --report');
  lines.push('# 单独运行本文件');
  lines.push('node --import tsx --test packages/client/tests/frontend-conventions.test.ts');
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

if (process.argv.includes('--report')) {
  const report = buildReport(collectAll());
  const reportPath = process.env.WEAVE_CONVENTIONS_REPORT
    ? resolve(process.env.WEAVE_CONVENTIONS_REPORT)
    : join(ROOT, '.cache/work/frontend-conventions-violations.md');
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, report, 'utf8');
  const result = collectAll();
  const byRule = new Map<string, number>();
  for (const violation of result.violations) byRule.set(violation.rule, (byRule.get(violation.rule) ?? 0) + 1);
  console.log(`report: ${reportPath}`);
  console.log(`violations: ${result.violations.length} / rules: ${RULES.length}`);
  for (const rule of RULES) console.log(`  ${rule.id}: ${byRule.get(rule.id) ?? 0}`);
  process.exit(0);
}
