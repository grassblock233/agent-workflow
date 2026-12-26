import {
  ArrowRightIcon,
  BoxesIcon,
  CheckIcon,
  DatabaseIcon,
  FileTextIcon,
  FolderIcon,
  HistoryIcon,
  LibraryIcon,
  MergeIcon,
  MessageSquareTextIcon,
  MonitorIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SignpostIcon,
  SquareIcon,
  StickyNoteIcon,
  UserIcon,
  WorkflowIcon,
  WrenchIcon,
  type LucideIcon,
} from 'lucide-react';

/**
 * 节点类型图标。值直接是 Lucide 组件对象，调用方按 `icon={...}`/子元素渲染，
 * 不保留旧的名称查表与 Icon 包装。
 */
const kindIcons: Record<string, LucideIcon> = {
  start: PlayIcon,
  end: SquareIcon,
  agent: UserIcon,
  tool: WrenchIcon,
  module: BoxesIcon,
  condition: SignpostIcon,
  subgraph: WorkflowIcon,
  constant: MessageSquareTextIcon,
  input: ArrowRightIcon,
  file: FileTextIcon,
  directory: FolderIcon,
  text: FileTextIcon,
  template: LibraryIcon,
  result: MonitorIcon,
  concat: PlusIcon,
  extract: SearchIcon,
  branch: SignpostIcon,
  merge: MergeIcon,
  wait: HistoryIcon,
  loop: RefreshCwIcon,
  question: MessageSquareTextIcon,
  confirm: CheckIcon,
  note: StickyNoteIcon,
  memory: DatabaseIcon,
  call: WorkflowIcon,
};

export function nodeKindIcon(kind: string): LucideIcon {
  return kindIcons[kind] ?? SquareIcon;
}
