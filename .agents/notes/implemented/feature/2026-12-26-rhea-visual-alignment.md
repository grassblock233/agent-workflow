# Agent Note: 按参考截图把界面视觉层对齐到 base-rhea

Status: implemented

## Problem

[上一轮迁移](../architecture/2026-12-26-shadcn-base-ui-frontend.md)已经把界面组件、浮层、表单和样式入口重建到 shadcn、Base UI 与 Tailwind CSS v4，但生成组件采用 `base-nova` 风格：控件与输入是 8px 方角描边，卡片与弹窗是 12px 圆角，页面底色为 `#fbfbfb`，菜单使用 8px 圆角，Inter 只写在字体栈里而没有随构建提供。参考截图来自 shadcn 首页，其中卡片区实际使用 `base-rhea`（[首页卡片](https://ui.shadcn.com/) 的 `CardsDemo` 导入 `@/styles/base-rhea/ui/*`，外层套 `.theme-neutral`）：纯白承载面、中性灰阶、10px 基准圆角、胶囊按钮与填充式输入、18px 菜单、24px 卡片与弹窗，以及居中紧凑的无衬线拉丁字体。两者并排时，按钮形状、输入表面、卡片圆角和字体差异很直接，单改几个颜色无法消除。

同时，迁移后的组件带有本地行为修正（Toast 定位与计时、Sidebar 去掉 cookie 与快捷键、Dialog 中文关闭名、Spinner 可访问名称、状态变体、移动断点等），业务弹窗与面板还依赖既有宽度、高度、锚点类名；视觉对齐不能把这些行为、选择器钩子或已验收的几何约束一起覆盖掉。

## Decision

`packages/client` 在现有 Base UI 组件与业务结构上套用 `base-rhea` 视觉层，后端 API、运行模型、路由、工程文件、桌面主进程职责与已验收的交互语义保持不变。`components.json` 的 `style` 改为 `base-rhea`。完整界面约定见[界面体系](../../../../docs/guides/ui-system.md)；参考来源、逐组件差异与取舍依据记录在本地研究笔记 `.cache/research/rhea-visual-alignment.md`。后续按审计补齐组件库控件（`Progress`/`Avatar`、面包屑/计数/快捷键模式、Tooltip 与 Kbd）并修复窄屏与只读画布细节，见[组件库控件与视觉细节打磨](2026-12-26-shadcn-controls-detail-polish.md)。

### 令牌与字体

- 基础色板对齐 shadcn neutral 预设：浅色 `background`/`card`/`popover` 为 `#ffffff`，`foreground` `#0a0a0a`，默认黑白灰主题的 `primary` 为 `#171717`，`secondary`/`muted`/`accent` 为 `#f5f5f5`，`muted-foreground` `#737373`，`border`/`input` `#e5e5e5`，`sidebar` `#fafafa`；暗色 `background` `#0a0a0a`，`card`/`popover`/`sidebar` `#171717`，次要表面 `#262626`，弱文字 `#a3a3a3`，边框 `#2a2a2a`，输入 `#363636`。侧栏、图表与状态令牌同步到同一灰阶；`chart-1..5` 取 neutral 预设的五档灰。
- `--radius` 由 `0.5rem` 调为 `0.625rem`。由此 `rounded-2xl` 为 18px，在 32px 控件上形成胶囊；卡片、弹窗与确认框使用 `rounded-[min(var(--radius-4xl),24px)]`（24px）。
- 新增 `@fontsource-variable/inter` 依赖，在 `app.css` 引入 `wght.css`，字体栈以 `'Inter Variable'` 开头、中文回落到系统无衬线字体。构建产物包含 Inter 各子集字体，浏览器只按 `unicode-range` 下载需要的拉丁子集；桌面 CSP 的 `font-src 'self'` 无需放宽。
- 保留 Weave 扩展状态色（`destructive`、`success`、`warning`、`info`）、四种主题色与 `--ring: var(--brand)`。参考 neutral 预设使用中性灰焦点环与另一组红色破坏色；Weave 继续让焦点与主操作随主题色变化，并把这两项记为有意差异。界面正文仍为 13px，不随参考站点的 14px 基准放大。

### 组件与业务表面

- `components/ui` 按 `.cache/rhea-ref/src/*.tsx` 的类名差异逐项迁移：Button 胶囊与内边距、Card 24px 圆角/`shadow-sm`/`ring-foreground/5`、Input/Textarea/Select/Combobox/InputGroup 的填充式表面与透明边框、Dialog/AlertDialog/Sheet 的 `shadow-xl`/`ring-foreground/5`/24px 圆角与深色遮罩、Tabs/Item/Badge/Alert/Empty/CodeBlock 的胶囊与间距、Dropdown/Context/Popover/Tooltip 的 18/22/14px 圆角与菜单项尺寸、Switch/Checkbox/Radio 的填充式状态、Sidebar 的 `rounded-xl` 菜单与 `px-3`。不重新安装整份组件，也不切换到 Radix。
- 弹窗套件统一到 `components/patterns/dialog-layout.ts`：共享 `dialogHeaderClass`、`dialogBodyClass` 与无边框页脚 `dialogFooterClass`（`px-7 pt-2 pb-4`）；`CreateProjectDialog`、`NewWorkflowDialog`、`UnsavedDialog`、`DirectoryDialog`、`ToolLibrary` 详情、`ShellApproval` 与 `PendingInteraction`/`Todo` 使用同一组左右留白与页脚节奏，弹窗外部尺寸不变。
- 业务层把卡片与面板的硬编码圆角迁到 rhea 尺度：资料库卡片、Agent/模块/模板/工具卡、MCP 与技能列表/详情、运行历史、团队任务、问题卡、能力条目、编辑标签、画布面包屑与缩放控件；资料库卡片的 footer 显式补 `border-t pb-5`，避免 `p-0` Card 的页脚贴住 24px 底边。画布节点、端口、全览框、缩略图、面板分隔条、桌面窗口按钮与标题栏保留各自的几何圆角；问题卡和面板的宽度、高度、锚点不做改动。
- 生成组件的本地修改继续登记在[界面体系 §6](../../../../docs/guides/ui-system.md#6-生成组件的本地修改)；其中 AlertDialog 宽度基类改为不依赖 `data-size` 变体的 `max-w-xs sm:max-w-md`，使调用方可覆盖到 460px。

### 测试与文档同步

- `packages/client/tests/frontend-conventions.test.ts` 只把 `@fontsource-variable/inter/wght.css` 加入 `app.css` 的外部样式白名单，其余三份样式、禁用依赖、原始颜色与 `dark:` 约束不变。
- `tests/e2e/studio.mjs` 的外观断言更新到新色值：浅色品牌标记 `#f5f5f5`/`#171717`，暗色标记 `#262626`/`#e5e5e5`，暗色页面底色 `#0a0a0a`；桌面静态页与原生窗口底色同步到 `#ffffff`/`#0a0a0a`。
- 研究笔记保存在 `.cache/research/rhea-visual-alignment.md`，业务层审计与几何风险清单保存在 `.cache/research/rhea-business-audit.md`；[界面体系](../../../../docs/guides/ui-system.md)、[客户端说明](../../../../packages/client/README.md)与[架构文档](../../../../docs/development/architecture.md)随代码更新。

## Alternatives considered

- **保留 base-nova，只调色板与字体。** 改动最小，既有组件与测试几乎无风险；但方角描边输入、8px 控件和 12px 卡片正是参考截图与当前界面最明显的视觉差异，仅换颜色只能得到“换了配色的 nova”。放弃。
- **只在欢迎页套 rhea，工作台与资料库保持 nova。** 欢迎页最容易贴近参考；但欢迎页、资料库、工作台与弹窗属于同一设计系统，混用会让同一按钮在进入工程前后变成两种形状。放弃。
- **用 shadcn CLI 预设重建整份组件。** 能直接得到 rhea 上游类名；但会覆盖 Toast、Sidebar、Dialog、Spinner 等本地修正，且业务层的卡片、页脚、面板与测试仍需逐项适配。选择逐组件迁移视觉类名并保留本地修正。
- **改回 Radix 或采用首页 Hero 的 Luma 按钮。** 首页 Hero 按钮来自 `radix-luma`，卡片区才是 `base-rhea`；为了一个 Hero 引入第二套浮层与样式体系不划算。Weave 保持 Base UI 与 rhea。
- **改用 Geist 字体。** 参考首页站点字面使用 Geist，比 Inter 更接近截图像素；但 `base-rhea` 预设声明的就是 Inter，后续用 CLI 增补组件会继续引入 Inter，同时中文仍走系统字体。选择跟随预设的 Inter，并在文档中记录首页字体差异。
- **把所有页面统一成参考首页的居中 Hero 布局。** 参考是营销首页，Weave 是工作台；布局与信息架构不在本次目标内，只迁移视觉语言。放弃。

## Consequences

- 全部 shadcn 组件、弹窗、资料库卡片、工作台 chrome 与画布浮层获得一致的胶囊、填充式输入、24px 承载面与 neutral 灰阶；代价是组件生成差异更大，后续更新需对照 rhea 上游与本地修改表逐项核对，不能再按 nova 预期合并。
- CardFooter 在 rhea 中不再自带边框、底色与下内边距；任何 `p-0` Card 若包含 footer，必须自己补 `border-t` 与 `pb-*`，否则页脚会贴住圆角底边。资料库四类卡片已按此处理。
- Inter 字体进入构建产物（约 315KB 的 woff2 子集，CSS 约增 12KB），首屏只请求拉丁子集；桌面资源清单与 CSP 仍只加载同源字体。
- `--ring` 继续跟随主题色、`destructive` 与状态色保留 Weave 既有色值、正文保持 13px；这些是与参考 neutral 预设的有意差异，换主题色时焦点与主操作仍保持一致。
- 参考首页的视觉实际有两层黑色（页面壳 `#000`、卡片区 `#0a0a0a`/`#171717`）与 Geist 字体；Weave 取 neutral 预设的 `#0a0a0a`/`#171717` 与 Inter，截图不是逐像素复刻，但组件几何、表面与层级一致。
- 业务层仍有少量小圆角例外（画布节点 12px、全览框 11–12px、缩略图 10px、窗口按钮方形、部分紧凑代码块 14px）；它们分别属于画布几何、系统 chrome 或密集内容，后续新增页面应优先使用组件与 rhea 尺度。

## Testing

- `npm run check`、`node --import tsx --test packages/client/tests/frontend-conventions.test.ts`（12 项）通过；`npm run build` 通过并产出 Inter 字体资源。
- 全量单元测试 `npm test`、浏览器回归 `npm run test:e2e`（含 `studio.mjs` 的新色值断言与 `layout.ts` 的弹窗/面板几何断言）通过；`npm run verify-notes` 校验本笔记与链接。
- 布局审计：`audit-main.mjs`、`audit-library.mjs`、`audit-runs.mjs`、`audit-forms.mjs` 无失败；已知的 390px 覆盖类告警沿用基线（问题卡/右卡覆盖画布控件），未新增失败。
- 桌面：`npm run desktop:build` 与 `npm run test:desktop` 校验静态页、资源清单与 CSP 仍通过。
- 人工核对覆盖浅色/深色、黑白灰/绿/蓝/紫、1440/1024/768/390 宽度与减少动态效果；对照参考截图检查欢迎页、创建工程弹窗、工作台、资料库、设置、运行过程、团队与审批界面。
