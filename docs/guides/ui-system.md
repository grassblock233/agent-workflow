# 界面体系

本文说明工程工作台界面层的组件分层、语义令牌、密度、图标、样式例外与弹层约定。它不重复描述具体页面的操作流程，页面行为见[工程工作台](workbench.md)、[画布与运行控制](canvas.md)、[侧卡与 Agent 过程](inspector.md)、[提问、待处理与交付](interactions.md)和[工程 Git 变更](workspace.md)；工具链与包边界见[架构与包分工](../development/architecture.md)。

## 1. 组件分层

- **基础组件**位于 `packages/client/src/components/ui/`，由 shadcn CLI 以 `base-rhea` 风格生成，使用 Base UI 原语、`cn` 合并类名与 Lucide 图标。生成文件归项目维护，新增或更新时先审阅生成结果，再按[本地修改登记](#6-生成组件的本地修改)保留项目调整。
- **组合组件**位于 `packages/client/src/components/patterns/`，只接收在两个以上位置出现且语义稳定的组合，例如对话框关闭状态（`request-dialog`、`confirm-dialog`）、复制反馈（`copy-button`）、内联提示（`inline-alert`）、JSON 字段编辑（`json-field`）、画布路径面包屑（`canvas-breadcrumb`）、小号计数徽标（`count-badge`）、快捷键展示（`shortcut-hint`）与弹窗布局/快捷键常量（`dialog-layout`、`dialog-keyboard`）。业务模块依赖 `components/patterns` 与 `components/ui`；基础组件与模式不导入工程、运行、资源库或桌面领域。
- **业务模块**继续按 `projects`、`library`、`workflow`、`run`、`approval`、`desktop` 等现有目录归属组织。只在一个功能内出现的组合留在该功能内，不提升为通用层。纯逻辑保留在业务目录，组件只接收数据与回调，不把工程或运行状态搬进基础组件。跨功能的基础能力放在 `lib/`：外观解析（`appearance`）、通知入口（`notify`）、代码高亮（`highlighter`）与受控 Markdown 渲染（`markdown-text`）。
- 业务代码不直接引入 `@base-ui/react` 的内部路径；需要新原语时先检查注册表与现有 `components/ui`，优先用组件与内置变体组合。

## 2. 样式入口与层顺序

- 样式只从 `packages/client/src/index.ts` 导入 `styles/app.css` 一次；`app.css` 同时引入随构建打包的 `@fontsource-variable/inter/wght.css`。`@weave/client/agent-tools` 不加载桌面或工作台样式。业务 TSX 不单独导入 CSS。
- 客户端只有三份样式文件：`styles/app.css`、`styles/react-flow.css` 与 `styles/markdown.css`。`app.css` 是唯一入口，声明层顺序（`theme`、`base`、`third-party`、`components`、`utilities`），引入 Tailwind v4、第三方样式与另外两份专用样式，并容纳语义令牌、基础规则、外观脚本约定和 Electron 标题栏的拖动/层叠规则。
- `react-flow.css` 承载 React Flow 的节点外框、端口、连线、画布布局、画布叠加面包屑与团队画布规则；`markdown.css` 只约束受控 Markdown 正文的段落、标题、列表、表格与代码块。业务页面、按钮、面板和对话框的视觉全部由组件变体与 Tailwind 工具类表达，不再保留页面专属 CSS 文件、`legacy` 层或兼容别名变量。
- `className` 只处理布局，例如 `max-w-*`、`mx-auto`、`flex`、`gap-*`；颜色、字号、圆角、边框与阴影由组件变体、语义令牌或组件自身规则决定。条件类使用 `cn()`，不使用 `space-x-*`/`space-y-*`，等宽高使用 `size-*`，文字截断使用 `truncate`，不手写 `dark:` 颜色覆盖。
- 除组件文件与三份样式表外不出现原始颜色值；间距、字体、边框和状态不使用行内样式表达。运行期几何值（画布坐标、面板尺寸、拖动位置）例外。
- 工作台右卡、底部面板、侧栏和画布详情的尺寸由 CSS 变量（如 `--studio-card-width`、`--studio-bottom-height`、`--studio-side-width`、`--panel`）与布局工具类表达；面板分隔条 `PanelSeparator` 以工具类提供拖动与焦点视觉，业务组件只传入所在边缘。

## 3. 语义令牌与主题色

语义名称以 shadcn 的变量为准：

| 令牌 | 用途 | 约束 |
| --- | --- | --- |
| `background` / `foreground` | 页面底色与正文 | 不用作卡片承载面 |
| `card` / `card-foreground` | 卡片、侧卡与面板承载面 | 与页面底色形成表面层次 |
| `popover` / `popover-foreground` | 菜单、弹出选择、工具提示与通知 | 浮层有独立层级 |
| `primary` / `primary-foreground` | 主操作、选中标记、焦点环 | 由主题色驱动；品牌强调色只映射到这里 |
| `secondary`、`muted`、`accent` | 次要填充、弱表面、悬停与选中表面 | 均配合对应的 `-foreground` |
| `destructive` | 危险操作与错误 | 不借用主题色 |
| `success`、`warning`、`info` | 状态图标、提示块与徽章 | 各自定义前景色与浅色表面，不由 `primary` 代替 |
| `border` / `input` / `ring` | 分隔线、字段边界与焦点 | 页面不另写灰色边框 |
| `sidebar`、`sidebar-*` | 侧栏表面与选中态 | 与主区域共享令牌，不另立色板 |

- 浅色与深色由 `:root` 与 `.dark` 上的 `light-dark()` 取值决定；`.dark` 是暗色变体的唯一依据，`color-scheme` 跟随解析后的模式。`data-accent` 只切换主操作、选中强调与焦点相关令牌，不改变表面层级。
- 基础色板取 shadcn 的 neutral 预设：浅色背景与卡片为纯白，正文 `#0a0a0a`，默认黑白灰主题的主操作为 `#171717`；次要/弱表面为 `#f5f5f5`，弱文字为 `#737373`，边框与输入为 `#e5e5e5`，侧栏为 `#fafafa`。暗色背景为 `#0a0a0a`，卡片、浮层与侧栏为 `#171717`，次要表面为 `#262626`，弱文字为 `#a3a3a3`。参考首页的页面壳与卡片区各用一层黑色（`#000` 与 `#171717`）；Weave 统一采用 neutral 预设，不按区域切换色板。
- `destructive` 与扩展的 `success`、`warning`、`info` 保留 Weave 既有状态色；`ring` 继续跟随 `primary`/主题色，以支撑四种主题色下的焦点可见性。参考 neutral 预设使用中性灰焦点环与红色破坏色，这两项是有意差异。
- 四种主题色为黑白灰（默认）、绿色、蓝色、紫色；模式为浅色、深色与跟随系统。偏好由[外观模块](../../packages/client/src/lib/appearance.ts)解析，Web 保存于 `weave.appearance` 与 `weave.accent`，桌面以主进程推送为准。
- 首屏外观由外置 `appearance.js` 在样式与组件执行前写入根元素；它由 `apps/web/src/appearance.ts` 打包，和运行时共享同一个纯解析函数，不新增内联脚本或放宽内容安全策略。
- 页面不直接操作根元素的类名或主题属性；外观切换统一通过设置界面与外观模块完成。

## 4. 密度与几何

- 界面正文 13px（`text-sm`），辅助信息 12px（`text-xs`），Markdown 正文 14px（`text-base`）。正文基准字号只在 `app.css` 的 `body` 与排版样式中设置。拉丁字符使用随构建打包的 Inter Variable，中文与符号回落到系统无衬线字体；参考首页本身使用 Geist，`base-rhea` 预设为 Inter，Weave 采用预设字体。
- 控件常规高度为 28px（`sm`）与 32px（默认）；密集操作可用 24px（`xs`），主要操作可用 36px（`lg`）。图标按钮与所在控件同高；按钮内图标由组件控制尺寸，调用处不写 `size-*`。
- 圆角以 10px 为基准（`--radius: 0.625rem`）：按钮、输入、选择器、页签、徽章与 Item 使用 `rounded-2xl`（18px），在 32px 常规高度上形成胶囊；卡片、弹窗与确认框使用 `rounded-[min(var(--radius-4xl),24px)]`（24px）；菜单 18px、Popover 与 HoverCard 22px、Tooltip 14px。画布节点、端口、全览框、缩略图与窗口控制按钮保持各自的几何圆角。
- 输入、文本域、选择器与搜索框采用填充式表面（`bg-input/50`、透明边框），焦点时显示主题色边框与光环；卡片、弹窗与浮层使用 `ring-foreground/5` 与 `shadow-sm`/`shadow-xl` 区分承载层级。
- 面板宽度、底部面板高度、侧栏折叠与拖动过冲由无样式交互引擎控制，通过 CSS 变量或网格约束表达，不在业务组件中写像素判断。
- 同一栅格行的卡片被拉伸到相同高度时，页脚操作与底部计数行贴底对齐；输入框、选择器与同组操作按钮保持同一行高或底部对齐，不出现互相覆盖。
- 画布自动适应在窄视口保留最小缩放：宽度小于 500px 时最小 0.8，小于 900px 时最小 0.65，避免整图缩到节点文字不可读；手动“适应全图”仍完整显示整图。窄屏（≤760px）展开右侧卡片或出现问题卡时隐藏画布缩放控件、缩略图与署名，避免控件残片从浮层边缘露出。
- 画布路径面包屑统一使用 `patterns/canvas-breadcrumb`：卡片药丸、12px 字号，当前项使用主题浅底与主色文字；画布、运行子图、编辑子图与团队视图共用同一外观，不再在 `react-flow.css` 中维护按钮式旧规则。

## 5. 交互与组合约定

- **表单**使用 `FieldGroup`、`Field`、`FieldLabel`、`FieldDescription` 与 `FieldError`，相关复选项使用 `FieldSet` 与 `FieldLegend`。字段仍由现有业务状态受控；错误同时设置 `Field` 的 `data-invalid` 与控件的 `aria-invalid`，禁用同时设置 `data-disabled` 与 `disabled`。搜索框与输入框内按钮使用 `InputGroup` 及专用部件。
- **按钮**使用 `Button` 的内置变体；仅图标按钮必须有中文可访问名称；忙碌状态由 `Spinner`、`data-icon` 与 `disabled` 组合；2 至 5 个互斥选项使用 `ToggleGroup`；危险操作不只靠颜色区分。
- **提示与快捷键**：图标按钮与需要说明的操作使用 `Tooltip`，不再依赖原生 `title`（仅截断文本保留 `title` 兜底），也不要同时写 `title` 与 `Tooltip`。快捷键用 `Kbd`/`KbdGroup` 展示；Tooltip 内通过 `patterns/shortcut-hint` 按平台显示 `Ctrl` 或 `⌘`，`aria-label` 独立提供可访问名称。禁用按钮上的 Tooltip 允许不显示，但可访问名称必须保留。
- **菜单与选择**使用 `DropdownMenu`、`ContextMenu`、`Popover`、`Select`、`Combobox` 与 `Command`，选项放入对应的 `Group`。键盘、分组、禁用项、选中标记与碰撞翻转由原语承担，业务代码不计算弹层坐标。
- **模态与确认**使用 `Dialog`、`AlertDialog`、`Sheet` 与 `Drawer`，始终提供可读标题（视觉隐藏时用 `sr-only`）。Dialog 的关闭拦截在受控的 `onOpenChange` 中调用 `details.cancel()`，需要确认或保存时调用 `onOpenChangeComplete` 后再卸载；异步逻辑不放进动画结束回调。破坏性操作使用 `AlertDialog` 并自行结束打开状态；`ConfirmDialog` 统一处理忙碌拒绝关闭、失败保留打开并显示错误与确认按钮不自动关闭。
- **受控请求对话框**统一使用 `components/patterns/request-dialog.ts` 的 `useRequestDialog`：组件挂载即打开，退出动画结束后通知调用方；`beforeDismiss` 返回 `false` 时取消失败关闭，适合提交中或未保存确认。
- **复制与 Markdown**：复制反馈统一使用 `components/patterns/copy-button.tsx`；代码、命令与工具输出块使用 `CodeBlock`，按需在 `CodeBlockActions` 中放入 `CodeBlockCopyButton`（可访问名称与播报已本地化为“复制/已复制”）。模型消息、结果、提示词、团队任务字段与团队消息正文使用 `lib/markdown-text.tsx` 的 `MarkdownText` 渲染，禁用原始 HTML、限制远程图片并拦截自动外链加载，桌面版外链交给主进程校验后打开；Markdown 之外的预格式文本使用等宽工具类而不是旧 CSS。
- **弹层层级**由 Dialog、Sheet、Drawer、菜单、Popover、Tooltip 与 HoverCard 自身处理，不在调用处添加 `z-50` 或 `z-[999]`。桌面标题栏位于内容层之上而低于门户浮层；内容区建立独立层叠上下文，通知视口在浮层之上。若新增容器改变层叠关系，调整承载容器或门户上下文，不覆盖单个浮层的层级。
- **页签与折叠**使用 `Tabs`、`Accordion` 与 `Collapsible`。需要保留滚动、草稿和筛选状态的页签使用 `keepMounted`，隐藏面板同时设为不可聚焦与不可读取，不依赖组件默认的卸载行为。
- **列表、空态与加载**使用 `Item`（置于 `ItemGroup` 中；可交互列表项用 `li role="listitem"` 包裹）、`Empty`、`Skeleton`、`Spinner`、`Progress`、`Badge`、`Separator` 与 `Alert`；不以带颜色的 `span` 或带边框的 `div` 仿造状态。`Item` 的 `interactive` 变体用于可点击列表行；侧栏、页签与分组计数使用 `CountBadge`（内部为 `Badge`，保留 `studio-count`/`studio-tab-pending` 钩子）；容量与下载进度使用 `Progress`，不写原生 `<progress>` 或手写宽度条。
- **侧栏**：顶部品牌块使用圆角方块与两行“织序 / WEAVE”标识，右侧是 32px 收起按钮；收起后品牌块原位变为同尺寸展开按钮。中部以可折叠的“工作流”分组和“资源”分组标签组织导航：工作流子列表沿左侧引导线缩进，新建行与工作流名称左对齐，排序与删除操作位于行尾；资源导航使用 32px 菜单项与 16px 图标。底部工程菜单显示 32px 圆形工程首字头像、工程名称、路径与上下切换箭头，收起时只保留头像。分组标签在图标栏中保持占位但不可见，使收起前后的图标纵向位置保持不变。
- **表格**只在内容天然是行列关系且需要表头语义时使用 `Table`；运行过程、聊天与团队消息使用聊天原语，不压进表格。
- **通知**使用 Base UI 版 Toast 的 `toast.add()`，业务通过 `lib/notify.ts` 的稳定入口发送。成功提示各自计时 4 秒，错误与提醒替换同一条并保留 8 秒，带“定位问题”动作时同时提供关闭入口；表单错误、锁丢失、版本冲突与需要持续处理的问题留在字段或页面中。
- **窄屏与触屏**：设置弹窗在 640px 以下将分类改为顶部横向页签；工作流行的排序与删除按钮在无 hover 的触屏设备直接显示，抽屉不渲染收起侧栏按钮；工作流页签保留纵向滚动并允许横向拖拽排序。列表卡片与弹窗页脚在窄宽度下换行而不重叠。
- **过程阅读**使用 `MessageScrollerProvider`、`MessageScroller`、`MessageScrollerViewport`、`MessageScrollerContent` 与 `MessageScrollerItem` 的固定嵌套，助手回复使用 `Message` 与 `Bubble`，系统说明与轮次分隔使用 `Marker`，工具、推理与来源步骤使用 `Trace` 及折叠部件，代码、终端、日志与差异使用 `CodeBlock`。滚动跟随、回看定位、可见性与“回到最新”由原语承担；运行数据按稳定 ID 提供锚点与读取位置，不手写滚动循环。审批与提问保持独立于 Trace 的交互条目。
- **只读画布**：快照、模板预览与模块预览保留端口图示与节点选中，但隐藏可拖拽的控制把手并关闭其指针交互；编辑模式继续保留 `$control` 把手以支持拖线。只读状态同时隐藏无意义的画布操作，不改变节点选择与卡片展开流程。
- **图标**按[图标规范](../reference/icons.md)使用 Lucide React 组件对象，不建立名称查表。

## 6. 生成组件的本地修改

以下修改在生成文件内直接维护；更新组件时用 `--dry-run` 与 `--diff` 核对差异，不直接覆盖。

| 组件 | 本地修改 |
| --- | --- |
| `toast.tsx` | 视口置于窗口顶部居中并位于门户浮层之上；默认向上滑动关闭；关闭按钮使用中文名称“关闭通知”；成功/警告/信息图标使用语义状态色；`Toaster` 默认最多同时显示 8 条；通知视口可访问名称改为“通知”；通知根节点不拦截底层点击，仅关闭与动作按钮可交互；圆角使用 `rounded-2xl` |
| `alert-dialog.tsx` | 宽度基类改为可被调用方覆盖的 `max-w-xs sm:max-w-md`（不保留按 `data-size` 生效的宽度变体），共享 `dialog-layout` 的确认框与删除框可指定 460px 等宽度；标题使用 `text-lg` |
| `trace.tsx` | 标题与描述允许收缩省略，长工具说明不再挤占标题或溢出到右侧图标 |
| `message.tsx` | `MessageAvatar` 保持顶对齐与固定尺寸，不随消息页脚上移或撑宽；团队消息头像使用 `size-7` |
| `dialog.tsx` | 关闭按钮位于 `top-4 right-4` 并带 `bg-secondary`，关闭按钮与底部关闭按钮文案改为“关闭”；`DialogTitle` 使用 `text-lg` 标题层级；页脚默认不再带边框与底色，业务弹窗通过 `dialogFooterClass` 统一页脚留白 |
| `spinner.tsx` | 可访问名称改为“加载中” |
| `badge.tsx`、`alert.tsx` | 增加 `success`、`warning`、`info` 变体，分别使用扩展状态令牌 |
| `item.tsx` | 增加 `interactive` 变体，供可点击列表行使用 |
| `sidebar.tsx` | 移除写入 cookie 的打开状态持久化与内置 `Ctrl/Cmd+B` 快捷键；打开状态和宽度由工作区设置与面板引擎控制；侧栏菜单、分组标签与操作按钮使用 `base-rhea` 的 `rounded-xl` 与 `px-3`，侧栏输入使用填充式表面；内置触发按钮的隐藏文案与名称改为“切换侧栏” |
| `code-block.tsx` | `CodeBlockCopyButton` 的可访问名称与播报改为“复制/已复制”；复制图标仍由 `CodeBlockActions` 自动显隐 |
| `sheet.tsx` | 内置关闭按钮的隐藏文案改为“关闭” |
| `questionnaire.tsx` | 上/下一题默认文案改为“上一题/下一题” |
| `hooks/use-mobile.ts` | 移动断点设为 1101px，与工作台现有窄窗口抽屉断点（不超过 1100px）一致 |

`components.json` 的 `style` 固定为 `base-rhea`；`app.css` 是唯一引入字体样式的位置，静态约定检查允许 `@fontsource-variable/inter/wght.css` 作为唯一外部字体样式。更新生成组件时以 `base-rhea` 上游为基准，逐项核对上表与 `dialog-layout`、画布几何样式，不把组件回退为 `base-nova` 的方角轮廓输入样式。

## 7. 测试约定

浏览器测试优先按角色、可访问名称与可观察行为定位控件，不依赖组件内部 `data-slot` 或页面专属样式类。断言覆盖焦点进入与归还、背景不可操作、关闭请求的取消或保持打开、菜单方向键与禁用项、选择器搜索与空值、受控页签保留内容、Toast 的计时与关闭，以及聊天与过程的锚点、跟随、回看和只读快照。外观验收同时断言 neutral 色板下的背景与品牌色；静态约定检查只约束稳定的目录与依赖边界，不代替行为测试。
