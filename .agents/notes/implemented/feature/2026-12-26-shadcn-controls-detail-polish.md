# Agent Note: 用组件库控件替换手写控件并修复视觉细节

Status: implemented

## Problem

[base-rhea 视觉对齐](2026-12-26-rhea-visual-alignment.md)之后，界面外观已经统一到胶囊控件、填充式输入与 24px 承载面，但业务层仍有一批手写控件、自造标记和细节问题：

- 手写控件与组件库重复：运行过程发言人头像、记忆池容量条与下载进度条、运行/编辑/团队三套面包屑、七处手写计数胶囊、多处只有原生 `title` 的图标按钮（其中撤销/重做与画布缩放还同时写了 `Tooltip`，会出现双提示），以及只用 `title` 表达字段规则的 Provider ID 输入。
- 细节与状态不一致：只读快照徽标直接显示 `completed` 等英文状态码；只读画布与预览仍显示可拖拽的方形控制把手；删除模型提供商的确认文案被 flex 拆成三行；团队任务描述与团队消息把 Markdown 原样显示，工作树/提交哈希在窄列里断成多行；底栏空态被 `Empty` 默认大内边距截断；运行历史状态筛选的选中态与未选中几乎同色；资料库 Skills/MCP 工具栏按钮比其它库页矮一档。
- 窄屏布局缺陷：≤700px 的旧 `.board .flow{height:55dvh}` 规则把统一画布压成 55dvh，底部出现空白带；≤720px 展开右卡或出现问题时，卡片盖住缩放控件与 `React Flow` 署名，只露出控件残片；未初始化 Git 时 390 动作栏被“Git 待处理”挤成三行，且顶栏导航与动作栏菜单都是三横线图标；窄屏自动适应把节点文字缩到 4–7px。

这些不是单一颜色或圆角问题，需要在组件选型、提示方式、窄屏策略和 e2e 定位之间做一轮成体系的调整，同时保留画布几何、面板引擎、问题卡浮层与已验收的交互契约。完整审计与用法依据记录在本地研究笔记 `.cache/research/control-usage-audit.md`、`.cache/research/shadcn-controls-playbook.md` 与 `.cache/research/visual-detail-audit.md`。

## Decision

在既有 Base UI + base-rhea 组件层上补齐缺失控件与共用模式，用组件库控件替换手写实现，并修复审计确认的视觉缺陷。后端 API、运行模型、路由、工程文件、桌面主进程职责与 e2e 已锁定的几何/选择器保持不变。界面约定同步到[界面体系](../../../../docs/guides/ui-system.md)。

### 组件与共用模式

- 从 base-rhea 注册表引入 `progress` 与 `avatar`：`MemoryDialog` 的条数/字符数容量条与 `DesktopFrame` 的下载进度条改用 `Progress`，不再写原生 `<progress>` 或手写宽度条；`ProcessView` 的发言人首字改用 `Avatar` + `AvatarFallback`，运行中 loading 图标改用 `Spinner`。
- 新增三个组合模式：
  - `patterns/canvas-breadcrumb.tsx`：画布、运行子图、编辑子图与团队视图共用同一套卡片药丸面包屑（12px、`rounded-xl`、当前项主题浅底 + 主色文字、粗指针 44px 最小目标）；删除 `react-flow.css` 里 `nav.run-breadcrumb` 的按钮式旧规则。`ProjectShell` 的手写 `<nav><button>` 与 `TeamWorkspace` 的 Button 面包屑都迁到该模式。
  - `patterns/count-badge.tsx`：侧栏计数、底部页签待办、节点分组、技能/MCP 列表等七处统一使用 `Badge`；保留 `studio-count` / `studio-tab-pending` 类名与 `aria-label`，e2e 定位不变。
  - `patterns/shortcut-hint.tsx`：Tooltip 中按平台显示 `Ctrl` 或 `⌘`，使用 `KbdGroup`/`Kbd`；撤销/重做 Tooltip 与编辑器框选说明改为 Kbd 展示，不再把快捷键写成普通文本。
- `patterns/inline-alert.tsx` 增加 `className` 与 `role` 透传（默认 `alert`，持续性连接状态用 `status`）；问题卡的同步失败与离线提示改用 `InlineAlert tone="warning"`，离线操作按钮继续复用 `action`。
- 图标按钮统一使用 `Tooltip`：动作栏的撤销/重做/保存/Git 待处理/运行/终止、顶栏的导航与缺失依赖、侧栏折叠/排序/删除、页签关闭、模块编辑器撤销/重做、画布缩放、问题卡翻页/关闭。与 Tooltip 重复的 `title` 全部删除；只保留截断文本的 `title` 兜底，以及 DropdownMenu/Popover 组合触发器上的 `title`。禁用按钮上的 Tooltip 允许不显示，`aria-label` 独立保留。
- 保存按钮移除 `title="保存当前工作流"`（它与新 Tooltip 会双提示），5 处 e2e 定位改为动作组 `.studio-actions` 内的“保存/保存*”按钮；其余按名称定位的按钮不受影响。
- 代码块复制：`ShellApproval` 命令、`RunTrace` 文本、`PromptDetails` 计划文本、`RunInspector` 边值、`ProcessView` 工具参数与结果加入 `CodeBlockActions` + `CodeBlockCopyButton`。`code-block.tsx` 的复制可访问名与播报、`sheet.tsx` 的关闭文案、`questionnaire.tsx` 的上下题默认文案、`sidebar.tsx` 的触发按钮文案改为中文，并登记到界面体系 §6。
- 只读画布：`Canvas` 在 `.board` 上输出 `data-readonly`，CSS 隐藏 `$control` 方形把手并把所有 handle 设为 `pointer-events: none`；保留 `data-port` 端口图示与节点选择。编辑模式仍保留控制把手以支持拖线。
- 团队任务与消息：任务描述、进展、阻塞原因、等待原因与团队消息正文使用 `MarkdownText`，仍由 `TeamText`/`CollapsibleText` 承担行数预览与展开；工作树与核验结果改为整行等宽块并允许 `break-all`，避免哈希与分支在窄列中折成多行。
- 列表语义：技能列表、MCP 服务列表与编辑器节点目录的可交互 `Item` 包入 `li role="listitem"`；节点目录条目补 `title` 以便悬停识别被截断的名称。

### 视觉细节与窄屏

- 删除 `≤700px` 下 `.graph-area` 与 `.board .flow` 的 55dvh 高度覆盖，让统一画布在窄屏填满可用区域；`useCanvasGeometry` 的自动适应按视口宽度设置最小缩放（`<500px` 为 0.8、`<900px` 为 0.65），手动“适应全图”仍使用完整 `canvasFit`，1440 下的自动适应不变。
- `≤760px` 展开右侧卡片或出现问题卡时隐藏 `.canvas-controls`、`.react-flow__attribution` 与（容器查询已处理的）缩略图；暗色下署名背景改为透明，消除 `#171717` 补丁。
- 未初始化 Git 时，≤720px 将“Git 待处理”收进动作栏菜单，动作组不再被挤到第三行；菜单触发器改用 `EllipsisIcon`，与顶栏导航三横线区分。
- 只读快照徽标通过 `status()` 映射为中文状态；底栏空态使用紧凑 `Empty` 覆盖，不再被 220px 面板截断；运行历史筛选选中态改用前景色填充与反色文字；个人模板空态使用带说明的虚线 `Empty`。
- 资料库统一：Skills 与 MCP 工具栏按钮改为默认 32px 并与其它库页一致，MCP 动作靠右；内置 Agent 卡只保留一个“内置只读”徽标；扩展能力节点列表以技能 ID 作标题、来源作类型，避免两条都被截成同一前缀。
- 表单与弹窗细节：删除模型提供商首句包入 `<p>`，不再拆行；设置弹窗高度由 720px 调到 780px 以容纳提供商编辑，Provider ID 规则改由 `FieldDescription` 常驻说明；同一行控件高度统一（删除端口按钮 32px、模型参数/移除模型 icon 32px、技能来源 ToggleGroup 32px）。
- 欢迎页“移除”从常驻浅红填充改为 ghost 红色文字按钮，保留 title 说明与可访问名称。

### 保留边界

- 不替换：画布节点/端口/全览/缩略图几何、面板引擎 `PanelSeparator`、`QuestionCard`/`Todo` 的浮层与草稿结构、`DesktopFrame` 标题栏与窗口按钮、`QuestionOptions` 的 `role="group"`、工作台 `.studio-*` 几何与 e2e 钩子、侧栏折叠按钮的 32px 几何。
- 不为“用组件”而改：`Switch` 保持零使用（现有布尔项均为提交型表单/多选），`Select` 不换 `Combobox`、`Table`/`ScrollArea`/`Drawer`/`HoverCard`/`ContextMenu`/`Accordion` 无场景不引入，`QuestionCard` 不整卡换成 `Questionnaire`。
- 未处理项：运行消息卡片的“回到最新”浮动按钮仍可能压住表格右下角（聊天浮层模式，保留）；设置弹窗固定高度在“通用设置”页仍有空白（避免切页签跳动）；`DirectoryDialog` 的当前目录路径与面包屑重复显示（保留）。

## Alternatives considered

- **只做样式微调，不引入新组件。** 改动最小，但运行时仍混用原生进度条、手写头像、三套面包屑与裸计数胶囊，后续每个新页面都要重新决定；选择补齐 `Progress`/`Avatar` 与共用模式。
- **把 Skills/MCP 的刷新/新建动作提升到“能力库”页头。** 这样能与 Agents/Modules/Templates 的页头动作完全同构；但动作状态属于各页签组件，需要跨组件提升状态或引入上下文，收益只是位置一致。选择统一尺寸与右对齐，保留动作在页签工具栏内。
- **继续保留 `title` 作为 Tooltip 兜底（或保留保存按钮的 title）。** 能少改几处 e2e 定位；但浏览器原生提示延迟约 1 秒、不可样式化，且与 `Tooltip` 并存时会出现双提示。选择删除重复 `title`、同步定位器，并保留 `aria-label`。
- **把窄屏自动适应统一提高 `minZoom`。** 实现最简单；但会改变 1440 下“适应全图”的行为，也会破坏现有画布与模块预览测试。选择只在 `<900px` 视口下限制自动适应，手动适应全图仍完整显示。
- **团队任务字段继续纯文本展示。** 模型生成的 `**粗体**`、列表等标记会直接暴露；改为 Markdown 会增加渲染成本并可能影响精确文本断言。选择只把描述/进展/阻塞/等待与团队消息改为 Markdown，保留原有 `team-text`、折叠与精确文本可匹配的段落结构。
- **用 `ToggleGroup` 替换团队成员单选、用 `Switch` 替换所有 Checkbox。** 语义上接近，但会改变 e2e 的角色契约（checkbox/radio）与点击已选项的取消行为，收益有限。保留现有控件并在手册中记录判据。

## Consequences

- 收益：运行过程与下载/容量条使用组件库进度控件；头像、面包屑、计数、快捷键与提示方式在全站一致；只读画布不再出现可拖拽把手与控件残片；团队任务与消息可读性提升；390/768 画布与动作栏不再出现大面积空白、三行挤压或不可读的整图缩放。
- 代价：新增 `progress.tsx`、`avatar.tsx` 与三个 pattern，后续更新 shadcn 组件时要继续对照界面体系 §6 的本地修改表（code-block/sheet/questionnaire/sidebar 的文案本地化）。
- 窄屏初始视图不再保证整张图可见，部分节点需要平移或点“适应全图”；这是为了可读性做的有意取舍。
- 保存按钮的 e2e 定位从 `button[title="保存当前工作流"]` 改为 `.studio-actions` 内的名称匹配；运行历史筛选的选中色与 `InlineAlert` 在问题卡中的角色/边框变化会改变少量截图与高度。
- `layout.ts` 新增“未初始化 Git 的 390 动作栏”场景，避免该回归再次漏检；其余既有几何断言未放宽。
- 不涉及后端、持久化、协议、桌面主进程或桌面静态页；e2e 与单测同步覆盖被替换的控件与状态。

## Testing

- `npm run check`、`npm run build` 通过；`node --import tsx --test packages/client/tests/frontend-conventions.test.ts` 12 项通过。
- 单元测试 `npm test`：820 项中 818 通过、0 失败、2 跳过；`runView.test.ts` 同步 `Progress` 的 `role="progressbar"`/`aria-valuenow` 断言与 `Avatar` 的 `.process-avatar` 类名匹配，`desktop.test.ts` 同步下载进度断言。
- 浏览器回归 `npm run test:e2e`：11 个套件全部通过，包含新增的“未初始化 Git 的 390 动作栏与菜单”场景、团队任务/消息 Markdown、保存按钮新定位与画布 390/768 自动缩放。
- 桌面：`npm run desktop:build` 通过（65 个资源）；`npm run test:desktop` 111 项中 110 通过、0 失败、1 跳过。
- 布局审计：`audit-main` 无失败，仅保留全览 SVG 连线的既有重叠告警；`audit-library` 无失败，剩余 9 条 `control-row-height-mismatch` 均为嵌套图标按钮（Agent 编辑器页签与关闭、InputGroup 内 24px 选择目录）的启发式告警；`audit-runs` 无失败且 0 告警；`audit-forms` 无失败（行高告警 5→0、重叠 7→4、遮挡 24→8）；`audit-team` 无失败；`audit-approval` 无告警，仍复现基线已有的 `mobile-approval: SHELL_DECISION_REQUIRED`。
- 视觉复核：重构建后实测 390 画布高度由 464px 提升到与可用区一致（712px）；390 打开右卡后缩放控件、缩略图与署名均为 `display: none`；390/768 初始缩放为 0.8/0.65；模型提供商编辑在 780px 设置弹窗内完整显示；运行历史筛选选中为前景色胶囊；团队任务描述/工作树与模板空态截图复核通过。
- `npm run verify-notes`：114 篇笔记的目录、格式、相对链接与归档封印通过。
