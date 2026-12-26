import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { ProjectInfo } from '@weave/contracts';
import {
  CheckIcon,
  ChevronsUpDownIcon,
  CircleHelpIcon,
  CpuIcon,
  FolderKanbanIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  SunIcon,
  XIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FieldLegend, FieldSet } from '@/components/ui/field';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { desktopBridge, type DesktopWindowState } from '../desktop/bridge';
import {
  ACCENT_KEY as accentKey,
  APPEARANCE_KEY as appearanceKey,
  readWebAccent,
  readWebAppearance,
  restoreWebAppearance,
  type AccentName,
  type AppearanceMode,
} from '../lib/appearance';
import { notifyError } from '../lib/notify';

const repository = 'https://github.com/grassblock233/agent-workflow';

const modeOptions = [
  ['light', '浅色', SunIcon],
  ['dark', '深色', MoonIcon],
  ['system', '跟随系统', MonitorIcon],
] as const satisfies readonly [AppearanceMode, string, typeof SunIcon][];

type Theme = AppearanceMode;
type Accent = AccentName;
const accents = [
  ['gray', '黑白灰'],
  ['green', '绿色'],
  ['blue', '蓝色'],
  ['purple', '紫色'],
] as const satisfies readonly [Accent, string][];

export type SettingsPage = 'general' | 'project' | 'models';

export function SettingsDialog({
  initialPage,
  children,
  models,
  trigger,
  onClose,
}: {
  initialPage: SettingsPage;
  children: ReactNode;
  models: ReactNode;
  trigger: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const [page, setPage] = useState<SettingsPage>(initialPage);
  const [visitedProject, setVisitedProject] = useState(initialPage === 'project');
  const bridge = desktopBridge();
  const [theme, setTheme] = useState<Theme | undefined>(() =>
    bridge ? undefined : readWebAppearance(),
  );
  const [accent, setAccent] = useState<Accent | undefined>(() =>
    bridge ? undefined : readWebAccent(),
  );
  const [busy, setBusy] = useState(false);
  const report = notifyError;
  const { open, onOpenChange, onOpenChangeComplete } = useRequestDialog({ onClose });
  const compactQuery = '(max-width: 639px)';
  const [compact, setCompact] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(compactQuery).matches,
  );

  useEffect(() => {
    const media = window.matchMedia(compactQuery);
    const sync = () => setCompact(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (!bridge) {
      const sync = () => {
        setTheme(readWebAppearance());
        setAccent(readWebAccent());
      };
      window.addEventListener('storage', sync);
      return () => window.removeEventListener('storage', sync);
    }
    const sync = (state: DesktopWindowState) => {
      setTheme(state.themeSource);
      setAccent(state.accent);
    };
    let live = true;
    void bridge
      .windowState()
      .then((result) => {
        if (live && result.ok) sync(result.value);
        else if (live) report('无法读取外观设置');
      })
      .catch(() => {
        if (live) report('无法读取外观设置');
      });
    const off = bridge.onWindowState(sync);
    return () => {
      live = false;
      off();
    };
  }, [bridge, report]);

  async function choose(value: Theme | Accent) {
    const isMode = value === 'system' || value === 'light' || value === 'dark';
    setBusy(true);
    try {
      if (bridge) {
        const result = await bridge.setTheme(value);
        if (!result.ok) throw Error(result.code);
      } else {
        const key = isMode ? appearanceKey : accentKey;
        if (value === 'system' || value === 'gray') localStorage.removeItem(key);
        else localStorage.setItem(key, value);
        restoreWebAppearance();
      }
      if (isMode) setTheme(value);
      else setAccent(value);
    } catch {
      report('无法保存外观设置，请检查本机存储权限。');
    } finally {
      setBusy(false);
    }
  }

  function changePage(next: string) {
    const target = next as SettingsPage;
    if (target === 'project') setVisitedProject(true);
    setPage(target);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        showCloseButton={false}
        finalFocus={trigger}
        className="flex h-[min(90dvh,780px)] w-[min(850px,calc(100%-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[850px]"
      >
        <DialogHeader className="flex flex-none flex-row items-center justify-between gap-2 px-5 pt-4 pb-3 sm:px-7 sm:pt-5">
          <DialogTitle>设置</DialogTitle>
          <DialogClose
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="bg-secondary"
                aria-label="关闭设置"
              />
            }
          >
            <XIcon aria-hidden="true" />
          </DialogClose>
        </DialogHeader>
        <Tabs
          orientation={compact ? 'horizontal' : 'vertical'}
          value={page}
          onValueChange={changePage}
          className={cn('flex min-h-0 flex-1 gap-0', compact ? 'flex-col' : 'flex-row')}
        >
          <TabsList
            variant={compact ? 'default' : 'line'}
            aria-label="设置分类"
            className={
              compact
                ? 'flex w-full flex-none flex-row items-center justify-start gap-1 rounded-2xl p-1 group-data-horizontal/tabs:h-10'
                : 'flex w-[170px] flex-none flex-col items-stretch justify-start gap-1 rounded-none p-0 pt-2 pl-3'
            }
          >
            <TabsTrigger
              value="general"
              className={
                compact
                  ? 'h-8 flex-1 justify-center gap-2 px-2'
                  : 'h-9 flex-none justify-start gap-2.5 px-3'
              }
            >
              <SettingsIcon aria-hidden="true" />
              通用设置
            </TabsTrigger>
            <TabsTrigger
              value="project"
              className={
                compact
                  ? 'h-8 flex-1 justify-center gap-2 px-2'
                  : 'h-9 flex-none justify-start gap-2.5 px-3'
              }
            >
              <SlidersHorizontalIcon aria-hidden="true" />
              工程设置
            </TabsTrigger>
            <TabsTrigger
              value="models"
              className={
                compact
                  ? 'h-8 flex-1 justify-center gap-2 px-2'
                  : 'h-9 flex-none justify-start gap-2.5 px-3'
              }
            >
              <CpuIcon aria-hidden="true" />
              模型配置
            </TabsTrigger>
          </TabsList>
          <div className={cn('min-h-0 flex-1 overflow-auto pb-6', compact ? 'px-4 pt-4' : 'px-7 pt-2')}>
            <TabsContent value="general" keepMounted className="flex flex-col gap-5 outline-none">
              <h3 className="text-lg font-semibold">通用设置</h3>
              <FieldSet disabled={busy || !theme} className="gap-3">
                <FieldLegend variant="label" className="mb-0">
                  外观
                </FieldLegend>
                <ToggleGroup
                  aria-label="明暗模式"
                  multiple={false}
                  value={theme ? [theme] : []}
                  onValueChange={(values) => {
                    const next = values[0] as Theme | undefined;
                    if (next && next !== theme) void choose(next);
                  }}
                  disabled={busy || !theme}
                  className="grid w-full min-w-0 grid-cols-3 gap-2"
                  spacing={2}
                >
                  {modeOptions.map(([value, label, Icon]) => (
                    <ToggleGroupItem
                      key={value}
                      value={value}
                      variant="outline"
                      className="h-auto min-h-20 flex-col gap-1.5 px-2 py-3"
                    >
                      <Icon aria-hidden="true" />
                      {label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </FieldSet>
              <FieldSet disabled={busy || !accent} className="gap-3">
                <FieldLegend variant="label" className="mb-0">
                  主题色
                </FieldLegend>
                <ToggleGroup
                  aria-label="主题色"
                  multiple={false}
                  value={accent ? [accent] : []}
                  onValueChange={(values) => {
                    const next = values[0] as Accent | undefined;
                    if (next && next !== accent) void choose(next);
                  }}
                  disabled={busy || !accent}
                  className="grid w-full min-w-0 grid-cols-4 gap-2"
                  spacing={2}
                >
                  {accents.map(([value, label]) => (
                    <ToggleGroupItem
                      key={value}
                      value={value}
                      variant="outline"
                      className="h-auto min-h-20 flex-col gap-1.5 px-2 py-3"
                    >
                      <span
                        data-accent={value}
                        className="grid size-5 place-items-center rounded-full bg-brand text-brand-foreground"
                      >
                        {accent === value && (
                          <CheckIcon className="size-3" aria-hidden="true" />
                        )}
                      </span>
                      {label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </FieldSet>
            </TabsContent>
            {visitedProject && (
              <TabsContent
                value="project"
                keepMounted
                className="flex flex-col gap-4 outline-none"
              >
                <h3 className="text-lg font-semibold">工程设置</h3>
                {children}
              </TabsContent>
            )}
            <TabsContent value="models" keepMounted className="flex flex-col gap-4 outline-none">
              <h3 className="text-lg font-semibold">模型配置</h3>
              {models}
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

export default function ProjectMenu({
  project,
  iconsOnly,
  closing,
  onCloseProject,
  onSettings,
}: {
  project?: Pick<ProjectInfo, 'name' | 'path'>;
  iconsOnly: boolean;
  closing: boolean;
  onSettings: (trigger: HTMLButtonElement | null) => void;
  onCloseProject: (trigger: HTMLButtonElement | null) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const report = notifyError;
  const projectName = project?.name ?? '正在读取工程…';
  const projectInitial = project ? (Array.from(project.name)[0] ?? '工') : '';

  async function help() {
    const bridge = desktopBridge();
    if (bridge) {
      const result = await bridge.openExternal(repository).catch(() => undefined);
      if (!result?.ok) {
        report('无法打开项目仓库');
        return;
      }
    } else window.open(repository, '_blank', 'noopener,noreferrer');
  }

  return (
    <div className="studio-side-footer flex flex-col gap-0.5">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              ref={trigger}
              type="button"
              variant="ghost"
              className={cn(
                'h-12 w-full justify-start gap-2.5 rounded-lg px-2.5 text-left font-normal text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground',
                iconsOnly && 'justify-center gap-0 px-0',
              )}
              aria-label="工程菜单"
              title={iconsOnly ? '工程菜单' : undefined}
            />
          }
        >
          <Avatar className="size-8" aria-hidden="true">
            <AvatarFallback className="bg-brand-soft text-xs font-semibold text-brand">
              {projectInitial || <FolderKanbanIcon aria-hidden="true" />}
            </AvatarFallback>
          </Avatar>
          {!iconsOnly && (
            <>
              <span className="flex min-w-0 flex-1 flex-col text-left leading-tight">
                <span className="truncate text-[13px] font-medium text-sidebar-foreground">
                  {projectName}
                </span>
                <span className="truncate text-[11px] font-normal text-muted-foreground">
                  {project?.path ?? '\u00a0'}
                </span>
              </span>
              <ChevronsUpDownIcon aria-hidden="true" className="text-muted-foreground" />
            </>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="w-64">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="flex flex-col gap-0.5 font-normal">
              <span className="truncate text-sm font-medium text-foreground">
                {project?.name ?? '正在读取工程…'}
              </span>
              <span className="truncate text-xs text-muted-foreground">{project?.path}</span>
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              disabled={closing}
              onClick={() => onCloseProject(trigger.current)}
            >
              <LogOutIcon aria-hidden="true" />
              {closing ? '正在关闭…' : '关闭工程'}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onSettings(trigger.current)}>
              <SettingsIcon aria-hidden="true" />
              设置
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem onClick={() => void help()}>
              <CircleHelpIcon aria-hidden="true" />
              帮助
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
