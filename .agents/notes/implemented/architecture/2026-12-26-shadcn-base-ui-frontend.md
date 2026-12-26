# Agent Note: 用 shadcn、Base UI 与 Tailwind 重建前端界面层

Status: implemented

## Problem

[客户端](../../../../packages/client/README.md)原先约 3.3 万行 TSX/TS 与 8.2k 行 CSS 中，按钮、输入框、对话框、菜单、折叠和提示大多由页面内联 HTML 加业务 CSS 类组成，同一视觉规则分散在页面选择器和令牌中。原生 `<dialog>`、`<select>`、`<details>` 与自研的浮层定位、焦点处理、Toast、图标名称表并行存在，弹窗不能统一处理键盘、焦点归还和层叠，主题与样式也依赖页面导入顺序。[工程工作台](../../../../docs/guides/workbench.md)、[外观偏好](../feature/2026-12-19-project-menu-appearance.md)与[侧栏拖动](../feature/2026-12-19-sidebar-snap.md)定义了必须保留的交互边界，而旧实现把它们和展示代码耦合在巨型组件里。

## Decision

`packages/client` 的界面层以 shadcn、Base UI 与 Tailwind CSS v4 重建，后端 API、运行模型、URL 路由、工程文件格式、桌面主进程职责和现有业务规则保持不变。视觉语言最初采用 `base-nova`，随后在[按参考截图对齐到 base-rhea](../feature/2026-12-26-rhea-visual-alignment.md)中切换为胶囊控件、填充式输入与 24px 承载面；组件结构、交互边界与本地修改仍由本篇定义。完整视觉约定见[界面体系](../../../../docs/guides/ui-system.md)。

### 组件与依赖

- 基础组件由 shadcn CLI 生成到 `packages/client/src/components/ui`，无样式原语使用 Base UI；项目没有需要保留的 Radix 实现，只维护一套浮层行为。业务代码不直接导入 `@base-ui/react` 内部路径。
- 跨功能组合放在 `components/patterns`：`request-dialog`、`confirm-dialog`、`copy-button`、`inline-alert`、`json-field`、`dialog-layout` 与 `dialog-keyboard`。只在一个功能内出现的组合留在业务目录。
- 图标统一使用 Lucide React 组件对象（如 `icon={Trash2Icon}`），不建立名称到图标的运行时表；`bootstrap-icons` 依赖、字体引入和旧的 `primitives/Icon` 包装已删除。
- `cn` 包承担类名合并；通知采用 Base UI 版 shadcn Toast（`toast.add()`），由 `lib/notify.ts` 统一入口转发，成功提示各 4 秒、错误与提醒替换同一条并保留 8 秒；表单使用 shadcn Field 组合现有受控状态，不引入 React Hook Form、Zod 或 Sonner。
- 通用渲染与状态能力放在 `lib`：`appearance`（外观）、`notify`（通知）、`highlighter`（代码高亮）与 `markdown-text`（受控 Markdown）。受控 Markdown 禁用原始 HTML、限制远程图片并在桌面端拦截外链加载。

### 样式与令牌

- 样式只从 `packages/client/src/index.ts` 导入 `styles/app.css` 一次；客户端只保留 `styles/app.css`、`styles/react-flow.css` 与 `styles/markdown.css` 三份样式。`app.css` 承载层顺序（`theme`、`base`、`third-party`、`components`、`utilities`）、Tailwind v4、第三方样式导入、语义令牌、基础规则与 Electron 标题栏的拖动/层叠规则；`react-flow.css` 承载 React Flow 画布、节点、端口、连线、叠加面包屑与团队画布；`markdown.css` 只约束受控 Markdown 排版。
- 业务页面的按钮、表单、面板、对话框与工作台外壳全部由组件变体和 Tailwind 工具类表达；右卡、底部面板、侧栏、画布详情与问题卡的宽度/高度/响应式约束也落在组件工具类中，`--studio-*`、`--card-space`、`--panel` 等变量只承载运行期尺寸。旧的页面专属 CSS 文件、`@layer legacy`、旧变量别名和 `bootstrap-icons` 已删除。
- 语义令牌以 shadcn 变量为准，`primary` 映射品牌强调色，`accent`/`muted`/`secondary` 负责表面层次，状态使用扩展的 `success`/`warning`/`info`；浅色与深色由 `.dark` 驱动，`data-accent` 只切换主题色。
- 外观解析收拢到 `lib/appearance.ts`：`.dark` 是暗色变体的唯一依据，`color-scheme` 跟随解析后的模式；Web 与桌面保留各自偏好来源，首屏由外置 `appearance.js` 和桌面加载前脚本应用，不新增内联脚本或放宽 CSP。
- 生成组件的本地修改逐项登记在[界面体系](../../../../docs/guides/ui-system.md#6-生成组件的本地修改)：Toast 顶部居中/中文关闭名/时长与条数、Dialog 中文关闭名与标题层级、Spinner 可访问名称、状态变体、Item `interactive` 变体、Sidebar 移除 cookie 与快捷键、移动断点 1101px。

### 工作台、消息与面板

- 工作台外壳按可见区域拆到 `projects/shell/`：侧栏（Sidebar + Sheet 移动抽屉）、顶栏、动作栏与标签、主视图、右卡/底部外壳、弹窗入口。跨区域状态仍由 `ProjectShell` 的现有 Hook 与处理器持有，没有新增业务状态副本；`ProjectShell` 仍保留工作区状态组合，展示 JSX 已移出。
- 右卡 `SideCard`/`CardPanel`、底部 `BottomPanel`、团队页签与设置分类使用 `Tabs`；需要保留滚动、草稿或筛选状态的页签使用 `keepMounted`，隐藏面板不可聚焦且不参与读取，活动面板保留 `#studio-card-body` 等既有锚点。
- 面板尺寸保留自研无样式引擎，并把旧的水平/垂直封装合并为 `layout/usePanelResize.ts` + `layout/PanelSeparator.tsx`：`PanelSeparator` 只输出分隔条 DOM 约定与 Tailwind 视觉，调用方传入宽度属性、折叠预览与所在边缘；精确拖动、越界折叠、反向恢复、键盘步进与按工程持久化不使用 Resizable。
- 过程阅读使用 `MessageScroller`、`Message`、`Bubble`、`Marker`、`Trace` 与 `CodeBlock`；`ProcessView` 与 `TeamWorkspace` 通过 `MessageScroller` 组合呈现消息，`TeamWorkspace` 把消息列表委托给 `TeamInspector` 的同组组件。滚动跟随、回看定位与可见性由原语承担，运行数据提供稳定 ID、锚点与读取位置，不再使用虚拟列表或手写滚动循环。
- 画布节点保留 `.node-card` 作为 React Flow 测量边界与端口 Handle 的直接容器；节点内部布局、端口颜色（`data-port-type`）与全览控件视觉分别由组件工具类和 `react-flow.css` 表达。
- 删除所有原生 `<dialog>`/`<select>`/`<details>`/`confirm()`：对话框、选择器、折叠与确认分别改用 Dialog/AlertDialog、Select/Combobox、Collapsible/Accordion 与 `ConfirmDialog`；Windows/Linux 桌面菜单使用 DropdownMenu，标题栏与静态页改用同一套语义令牌。

## Alternatives considered

- **继续修补自研组件和页面 CSS。** 保留现有视觉与类名，改动范围看起来更小；但原生控件和手写浮层已经分散在 20 个对话框与 12 个折叠文件中，继续增加业务 CSS 只会让新页面复制同一套耦合。选择整体迁移。
- **采用 Radix 版 shadcn 再逐步改 Base UI。** Radix 示例与历史资料更多，迁移初期可能更快；但仓库没有既有 Radix 实现，保留两套浮层会重复维护定位、焦点和层叠行为，也偏离当前 shadcn 默认。选择直接使用 Base UI。
- **保留页面 CSS，仅替换少量按钮和对话框。** 局部换肤能与旧样式共存，回退容易；但未分层旧规则的优先级高于工具类，会持续覆盖新组件，迁移结果依赖导入顺序。选择分区迁移并在每个切片同时删除对应规则。
- **用通用分栏组件替换面板尺寸实现。** 现成组件能减少代码；但侧栏的连续拖动、越界阻尼/立即折叠、反向恢复、松手提交和按工程持久化是已验证行为，通用库不具备同等语义。保留自研无样式引擎并统一重复实现。
- **继续使用 Bootstrap Icons 并适配生成组件。** 可以少改图标调用；但字体体积、名称表和生成组件的图标约定会长期冲突。选择显式 Lucide 组件。
- **为过程阅读保留独立滚动控制器，只在视觉上换成聊天气泡。** 迁移面更小；但消息锚定、历史前插不跳动、可见范围和回到最新仍需自己维护，断线恢复和轮次回看已经证明这部分容易出错。选择聊天原语并保留稳定 ID 与恢复逻辑。
- **引入表单库重写现有表单。** 字段注册和校验更统一；但草稿、保存时机、权限、版本冲突和锁规则由现有逻辑定义，迁移不应改变它们。选择 Field 只接管呈现、标签、错误与键盘交互。
- **把剩余工作台外壳规则放进新的页面 CSS 或旧层。** 改动更少；但最终结构仍会多出非样式入口文件，并与“只有三份样式、布局由组件表达”的边界冲突。选择把外壳尺寸、标签与问题卡约束改写为 Tailwind 工具类，把画布叠加规则归入 `react-flow.css`。

## Consequences

- 组件与交互行为统一由 Base UI 原语承担，关闭拦截、焦点归还、下拉键盘、折叠与 Toast 计时有同一套实现；代价是升级生成组件时需按本地修改表逐项核对差异，业务表单仍保留原有受控状态与校验逻辑。
- 样式文件从多份页面 CSS 收敛为三份，旧类名只作为测试/选择器钩子保留；`legacy` 层与旧变量别名删除后，任何新页面都必须通过组件变体或 Tailwind 表达视觉，不能退回到页面 CSS。
- 静态约定检查 `packages/client/tests/frontend-conventions.test.ts` 固定以下边界：三份样式文件与唯一入口、禁用依赖与源码导入、旧原语/薄封装不恢复、字符串图标表与 Bootstrap 残留、原生控件与原生确认框、Base UI 公共路径、原始颜色/旧变量/行内样式、`dark:` 颜色覆盖、`components/patterns` 依赖方向、运行/团队消息的滚动跟随与 `MessageScroller` 组合，以及 Web 首屏外观与 CSP。
- 工作台外壳的定位与响应式规则迁入组件工具类后，几何约束依赖 Tailwind 任意值与容器/兄弟选择器（例如右卡、问题卡与底部恢复条的关系）；`studio.mjs` 的宽度、上沿与收起动画断言是主要回归保护，新增面板布局时应优先复用现有变量与钩子。
- 带 `keepMounted` 的隐藏页签仍保持挂载，内存占用略高于卸载模式；代价换来页签切换、草稿与滚动位置的保留。
- 桌面标题栏/静态页与 Web 共享语义令牌，首屏无主题闪烁；Electron 无边框拖动与层叠仍由 `app.css` 的桌面规则承担，打包资源清单与 CSP 校验见桌面测试。
- 人工视觉核对覆盖浅色/深色/系统跟随、四种主题色、窄窗口与移动宽度、减少动态效果；桌面真实窗口的人工检查仍受无头环境限制，由 `desktop:build`、桌面测试与静态页测试补充。

## Testing

- 单元测试覆盖外观解析与启动脚本一致、面板尺寸引擎、问题队列与草稿、节点状态、轮次与团队模型、侧卡/底部/快照渲染、桌面子组件与桌面静态页外观；新增 `appearance.test.ts`、`questionOptions.test.ts`、`frontend-conventions.test.ts` 并更新原有断言。
- 端到端测试覆盖欢迎页、画布、数字输入、工作台外壳、资源库、角色、业务审批、团队、轮次与能力库；断言改为角色、可访问名称与可观察行为，几何断言保留在 `studio.mjs` 的面板宽度/卡片上沿/标签与问题卡约束。
- `npm run verify-notes` 校验决策笔记树与链接；`npm run desktop:build` 与 `npm run test:desktop` 校验桌面资源清单、静态页外置脚本与 CSP。
