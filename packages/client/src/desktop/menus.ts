import type { DesktopMenuAction } from './bridge';

export type DesktopMenuItem =
  | { kind: 'separator' }
  | {
      kind: 'item';
      action: DesktopMenuAction;
      label: string;
      shortcut?: string;
      disabled?: boolean;
      danger?: boolean;
    };

export type DesktopMenuGroup = {
  id: 'file' | 'edit' | 'view' | 'help';
  label: string;
  items: DesktopMenuItem[];
};

/** 工程外壳向标题栏报告的能力；欢迎页不提供工程级命令。 */
export type DesktopShellState = {
  projectName?: string;
  hasProject: boolean;
  activeWorkflow: boolean;
  canSave: boolean;
  canCloseProject: boolean;
  hasTabs: boolean;
  workflowView: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canCopy: boolean;
  canCut: boolean;
  canPaste: boolean;
  canSelectAll: boolean;
  sidebarAvailable: boolean;
  bottomAvailable: boolean;
};

export const EMPTY_DESKTOP_SHELL_STATE: DesktopShellState = {
  hasProject: false,
  activeWorkflow: false,
  canSave: false,
  canCloseProject: false,
  hasTabs: false,
  workflowView: false,
  canUndo: false,
  canRedo: false,
  canCopy: false,
  canCut: false,
  canPaste: false,
  canSelectAll: false,
  sidebarAvailable: false,
  bottomAvailable: false,
};

export type DesktopMenuContext = {
  role: 'welcome' | 'project';
  shell?: DesktopShellState;
  /** 焦点是否位于可编辑文本（输入框、文本域或 contenteditable）。 */
  editableFocused?: boolean;
};

const sep: DesktopMenuItem = { kind: 'separator' };

/**
 * 标题栏菜单定义。欢迎页只保留应用级命令（新建、打开、最近、退出与帮助），
 * 不显示保存、关闭工程、欢迎页或侧栏/底部面板等工程专用项。
 */
export function buildDesktopMenus(context: DesktopMenuContext): DesktopMenuGroup[] {
  const shell = context.shell ?? EMPTY_DESKTOP_SHELL_STATE;
  const project = context.role === 'project' && shell.hasProject;
  const editable = context.editableFocused === true;
  const editEnabled = editable || project;

  const fileItems: DesktopMenuItem[] = [
    { kind: 'item', action: 'new-project', label: '新建工程' },
    { kind: 'item', action: 'open-project', label: '打开工程…', shortcut: 'Ctrl+O' },
    { kind: 'item', action: 'recent', label: '最近工程…' },
  ];
  if (project) {
    fileItems.push(
      sep,
      {
        kind: 'item',
        action: 'save',
        label: '保存',
        shortcut: 'Ctrl+S',
        disabled: !shell.canSave,
      },
      {
        kind: 'item',
        action: 'close-project',
        label: '关闭工程',
        disabled: !shell.canCloseProject,
      },
    );
  }
  fileItems.push(
    sep,
    {
      kind: 'item',
      action: 'close-tab',
      label: project && shell.hasTabs ? '关闭当前标签' : '关闭窗口',
      shortcut: 'Ctrl+W',
    },
    sep,
    { kind: 'item', action: 'quit', label: '退出织序', shortcut: 'Ctrl+Q' },
  );

  const undoDisabled = editable ? false : !(project && shell.canUndo);
  const redoDisabled = editable ? false : !(project && shell.canRedo);
  const cutDisabled = editable ? false : !(project && shell.canCut);
  const copyDisabled = editable ? false : !(project && shell.canCopy);
  const pasteDisabled = editable ? false : !(project && shell.canPaste);
  const selectAllDisabled = editable ? false : !(project && shell.canSelectAll);

  const editItems: DesktopMenuItem[] = [
    {
      kind: 'item',
      action: 'undo',
      label: '撤销',
      shortcut: 'Ctrl+Z',
      disabled: !editEnabled || undoDisabled,
    },
    {
      kind: 'item',
      action: 'redo',
      label: '重做',
      shortcut: 'Ctrl+Shift+Z',
      disabled: !editEnabled || redoDisabled,
    },
    sep,
    {
      kind: 'item',
      action: 'cut',
      label: '剪切',
      shortcut: 'Ctrl+X',
      disabled: !editEnabled || cutDisabled,
    },
    {
      kind: 'item',
      action: 'copy',
      label: '复制',
      shortcut: 'Ctrl+C',
      disabled: !editEnabled || copyDisabled,
    },
    {
      kind: 'item',
      action: 'paste',
      label: '粘贴',
      shortcut: 'Ctrl+V',
      disabled: !editEnabled || pasteDisabled,
    },
    sep,
    {
      kind: 'item',
      action: 'select-all',
      label: '全选',
      shortcut: 'Ctrl+A',
      disabled: !editEnabled || selectAllDisabled,
    },
  ];

  const viewItems: DesktopMenuItem[] = [];
  if (project) {
    viewItems.push(
      { kind: 'item', action: 'show-welcome', label: '欢迎页' },
      sep,
      {
        kind: 'item',
        action: 'toggle-sidebar',
        label: '切换侧栏',
        disabled: !shell.sidebarAvailable,
      },
      {
        kind: 'item',
        action: 'toggle-bottom',
        label: '切换底部面板',
        disabled: !shell.bottomAvailable,
      },
      sep,
    );
  }
  viewItems.push({ kind: 'item', action: 'reset-zoom', label: '缩放复位', shortcut: 'Ctrl+0' });

  return [
    { id: 'file', label: '文件', items: fileItems },
    { id: 'edit', label: '编辑', items: editItems },
    { id: 'view', label: '视图', items: viewItems },
    {
      id: 'help',
      label: '帮助',
      items: [
        { kind: 'item', action: 'about', label: '关于织序' },
        { kind: 'item', action: 'open-logs', label: '打开日志目录' },
        { kind: 'item', action: 'copy-diagnostic', label: '复制诊断编号' },
      ],
    },
  ];
}

export function menuItems(menu: DesktopMenuGroup): Extract<DesktopMenuItem, { kind: 'item' }>[] {
  return menu.items.filter(
    (item): item is Extract<DesktopMenuItem, { kind: 'item' }> => item.kind === 'item',
  );
}

/** 在可操作菜单项之间循环移动；全禁用时返回 -1。 */
export function stepEnabledItem(
  items: readonly DesktopMenuItem[],
  current: number,
  delta: number,
): number {
  const enabledIndices = items
    .map((item, index) => ({ item, index }))
    .filter(
      (entry): entry is { item: Extract<DesktopMenuItem, { kind: 'item' }>; index: number } =>
        entry.item.kind === 'item' && entry.item.disabled !== true,
    )
    .map((entry) => entry.index);
  if (enabledIndices.length === 0) return -1;
  const position = enabledIndices.indexOf(current);
  let next = position < 0 ? (delta > 0 ? 0 : enabledIndices.length - 1) : position + delta;
  next = ((next % enabledIndices.length) + enabledIndices.length) % enabledIndices.length;
  return enabledIndices[next] ?? -1;
}

export function firstEnabledItem(items: readonly DesktopMenuItem[]): number {
  return items.findIndex((item) => item.kind === 'item' && item.disabled !== true);
}

export function lastEnabledItem(items: readonly DesktopMenuItem[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === 'item' && item.disabled !== true) return index;
  }
  return -1;
}

export function stepMenu(current: number, delta: number, count: number): number {
  if (count <= 0) return -1;
  return ((current + delta) % count + count) % count;
}

export type EditableElementLike = {
  tagName?: string;
  isContentEditable?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  closest?: (selector: string) => unknown;
};

/** 输入框、文本域与 contenteditable 上的编辑快捷键优先交给原生文本编辑。 */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as EditableElementLike;
  if (element.disabled === true) return false;
  if (element.isContentEditable === true) return true;
  const tag = (element.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

/** 正文输入框或对话框内的菜单项不接管画布快捷键。 */
export function isTextEditingContext(target: unknown): boolean {
  if (!isEditableTarget(target)) return false;
  const element = target as EditableElementLike;
  if (element.isContentEditable === true) return true;
  return true;
}

export function shortcutLabel(action: DesktopMenuAction): string | undefined {
  for (const menu of buildDesktopMenus({ role: 'project', shell: { ...EMPTY_DESKTOP_SHELL_STATE, hasProject: true } })) {
    for (const item of menu.items) {
      if (item.kind === 'item' && item.action === action) return item.shortcut;
    }
  }
  return undefined;
}
