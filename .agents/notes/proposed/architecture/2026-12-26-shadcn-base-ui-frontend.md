# Agent Note: 用 shadcn、Base UI 与 Tailwind 重建前端界面层

Status: proposed

## Problem

[客户端](../../../../packages/client/README.md)约 3.3 万行 TSX/TS 与 8.2k 行 CSS 中，按钮、输入框、对话框、菜单、折叠和提示大多由页面内联 HTML 加业务 CSS 类组成，同一视觉规则分散在页面选择器和令牌中。原生 `<dialog>`、`<select>`、`<details>` 与自研的浮层定位、焦点处理、Toast、图标名称表并行存在，弹窗不能统一处理键盘、焦点归还和层叠，主题与样式也依赖页面导入顺序。[工程工作台](../../../../docs/guides/workbench.md)、[外观偏好](../../implemented/feature/2026-12-19-project-menu-appearance.md)与[侧栏拖动](../../implemented/feature/2026-12-19-sidebar-snap.md)定义了必须保留的交互边界，而现有实现把它们和展示代码耦合在巨型组件里。

## Proposal

把 `packages/client` 的界面层整体迁移到 shadcn（`base-nova` 风格）、Base UI 与 Tailwind CSS v4，删除重复建设的自研视觉组件和业务 CSS。设计令牌、组件结构、外壳、浮层、表单、列表、图标和过程阅读都由同一套体系承担，后端 API、运行模型、URL 路由、工程文件格式、桌面主进程职责和现有业务规则不变。完整范围、阶段顺序和检查项以实施计划为准。

### 技术选择

- 无样式原语采用 Base UI（`base-nova`）：它是当前 shadcn 默认实现，项目没有需要保留的 Radix 代码，只维护一套浮层行为；界面按 `render` 组合触发器和内容，不照搬 `asChild`。
- 样式采用 Tailwind CSS v4 与 CSS 令牌，不建立并行的 CSS-in-JS 或 CSS Modules；`components.json` 放在 `packages/client`，组件只在该包生成和维护。
- 图标改用 Lucide React，以组件对象作为属性或子元素传递，例如 `icon={Trash2Icon}`，不建立名称到图标的运行时表；删除两份 `bootstrap-icons` 依赖、字体和全局规则。
- `cn` 包承担类名合并，`lib/utils` 最多重导出它；通知采用 Base UI 版 shadcn Toast（`toast.add()`），不额外引入 Sonner；表单用 shadcn Field 组合现有受控状态，不引入 React Hook Form 或 Zod。
- 过程阅读采用 MessageScroller、Message、Bubble、Marker、Trace 与 CodeBlock，滚动跟随、回看定位、可见性、新消息提示和步骤折叠交给聊天原语；消息锚点和读取位置仍由现有运行数据按稳定 ID 提供。
- 面板尺寸保留自研无样式引擎并把 `PanelResize` 与 `VerticalResize` 合并为一套，精确拖动、折叠、过冲恢复与按工程保存不使用 Resizable。
- 外壳使用 shadcn Sidebar 的分组、图标态、移动 Sheet 与工具提示，宽度控制、拖动折叠、按工程记忆和桌面多窗口同步仍由现有规则驱动；移除生成组件写 cookie 的行为。
- 样式只从 `packages/client/src/index.ts` 导入 `styles/app.css` 一次；最终只保留 `app.css`、`react-flow.css`、`markdown.css`，旧样式在过渡期进入低优先级层并随功能切片删除。
- 外观解析收拢到 `lib/appearance.ts`：`.dark` 是暗色变体的唯一依据，`data-accent` 只切换强调色，`color-scheme` 跟随解析后的模式；Web 与桌面各自保留偏好来源，首屏由外置启动脚本和桌面加载前脚本应用。

## Alternatives considered

- **继续修补自研组件和页面 CSS。** 保留现有视觉与类名，改动范围看起来更小；但原生控件和手写浮层已经分散在 20 个对话框与 12 个折叠文件中，继续增加业务 CSS 只会让新页面复制同一套耦合。选择整体迁移。
- **采用 Radix 版 shadcn 再逐步改 Base UI。** Radix 示例与历史资料更多，迁移初期可能更快；但仓库没有既有 Radix 实现，保留两套浮层会重复维护定位、焦点和层叠行为，也偏离当前 shadcn 默认。选择直接使用 Base UI。
- **保留页面 CSS，仅替换少量按钮和对话框。** 局部换肤能与旧样式共存，回退容易；但未分层旧规则的优先级高于工具类，会持续覆盖新组件，迁移结果依赖导入顺序。选择分层过渡并在每个切片删除对应规则。
- **用通用分栏组件替换面板尺寸实现。** 现成组件能减少代码；但侧栏的连续拖动、越界阻尼/立即折叠、反向恢复、松手提交和按工程持久化是已验证行为，通用库不具备同等语义。保留自研无样式引擎并统一重复实现。
- **继续使用 Bootstrap Icons 并适配生成组件。** 可以少改图标调用；但字体体积、名称表和生成组件的图标约定会长期冲突。选择显式 Lucide 组件。
- **为过程阅读保留独立滚动控制器，只在视觉上换成聊天气泡。** 迁移面更小；但消息锚定、历史前插不跳动、可见范围和回到最新仍需自己维护，断线恢复和轮次回看已经证明这部分容易出错。选择聊天原语并保留稳定 ID 与恢复逻辑。
- **引入表单库重写现有表单。** 字段注册和校验更统一；但草稿、保存时机、权限、版本冲突和锁规则由现有逻辑定义，迁移不应改变它们。选择 Field 只接管呈现、标签、错误与键盘交互。

## Acceptance criteria

- `packages/client/src/components/ui` 只由 shadcn CLI 生成并审阅，`components/patterns` 只接收出现两次以上且语义稳定的组合；业务目录不再直接使用原生 `<dialog>`、`<select>`、`<details>`，也不再自行实现下拉定位、焦点陷阱、模态遮罩、滚动跟随或助手步骤折叠。
- 不再存在 Bootstrap Icons、名称查表图标包装、`Select.tsx`、`useModalDialog`、`useDropdown`、`SuccessToasts` 和两套面板拖动实现。
- 除 `app.css`、`react-flow.css`、`markdown.css` 外不再存在业务 CSS 文件，也没有从业务 TSX 单独导入 CSS；除样式表和 `components/ui` 外不再出现原始颜色值，除运行期几何值外不用行内样式表达间距、字体、边框或状态。
- `ProjectShell` 与大型编辑器拆成可辨认的职责单元；展示组合与业务状态分开，没有为拆分新增业务状态副本。
- 欢迎流程、工作台外壳、资源库与设置、工作流编辑、运行/团队/审批/交付与桌面外壳按阶段完成并从旧实现切换到新组件；每个阶段提交时旧实现与对应 CSS 已删除。
- 全部检查、单元测试、端到端测试与桌面构建通过；明暗、系统跟随、四种主题色、窄窗口、移动宽度、减少动态效果与桌面窗口完成人工核对。
- 静态约定检查覆盖禁止重新引入的依赖、字符串图标表、旧样式文件、原生控件与手写过程滚动，以及样式入口唯一性。
- [UI 体系参考](../../../../docs/guides/ui-system.md)、[图标规范](../../../../docs/reference/icons.md)、客户端说明、架构说明与决策记录随代码同步。

## Risks

- preflight 与旧 CSS 优先级改变未迁移页面：旧样式全部进入低优先级过渡层，基线截图和布局检查在阶段 0 记录，每个切片同时删除对应规则，不长期关闭 preflight。
- Base UI 的 `render`、受控状态与关闭事件不同于旧代码习惯：以当前安装版本的组件源码和文档为准，先在一个完整流程验证，再批量迁移。
- 原生模态改为门户后与画布、面板、桌面标题栏的层叠冲突：不给浮层补 `z-index`，调整承载容器或门户上下文，单独测试嵌套菜单和对话框。
- 关闭拦截、焦点归还和异步保存被组件动画打断：只用受控状态决定是否关闭，保存失败保持打开，用键盘和慢请求场景测试。
- 保留页签被组件默认行为卸载：共享保持挂载模式，隐藏内容不可聚焦或读取，测试切换后滚动与输入仍存在。
- MessageScroller 的锚点、跟随、可见性与现有断线恢复、轮次回看不完全一致：先用行为测试固定读取位置，用稳定 ID、Provider 选项与公开 Hook 表达，缺口在集成层补齐，不恢复手写滚动循环。
- 节点或虚拟列表包裹新组件改变测量：保留外部测量元素，迁移后核对尺寸、端口与滚动位置。
- 外观启动脚本与运行时逻辑漂移：共享纯解析规则，用同一组输入输出测试固定行为，并检查 Web 首屏、桌面加载前主题与 CSP。
