import { useState, type ReactNode, type RefObject } from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  SearchIcon,
  SearchXIcon,
  type LucideIcon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemGroup } from '@/components/ui/item';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from 'cn';
import PanelSeparator from '../layout/PanelSeparator';
import { usePanelResize } from '../layout/usePanelResize';

export type DirectoryItem = {
  title: string;
  type?: string;
  keywords?: string;
  group: string;
  index?: number;
  add: () => void;
};

/**
 * Tab icon is a Lucide component object. Legacy string names (the old `IconName`
 * union) remain accepted so existing callers keep type-checking, but they are not
 * rendered and no name-to-icon table is kept here.
 */
export type CardPanelTabIcon = LucideIcon | string;

export type CardPanelTab<T extends string> = {
  id: T;
  label: string;
  title: string;
  icon?: CardPanelTabIcon;
};

export function NodeDirectory({
  items,
  disabled,
  folded,
  onToggle,
  dragType,
}: {
  items: DirectoryItem[];
  disabled: boolean;
  folded: string[];
  onToggle: (label: string) => void;
  dragType?: string;
}) {
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const grouped = new Map<string, number[]>();
  items.forEach(({ group, title, type, keywords }, index) => {
    if (![group, title, type, keywords].some((value) => value?.toLowerCase().includes(search))) return;
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group)!.push(index);
  });
  const groups = [...grouped];
  return (
    <div className="studio-card-stack flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1.5">
        <h3 className="m-0 text-sm font-semibold text-foreground">
          {disabled ? '节点目录（只读）' : '添加节点'}
        </h3>
        <InputGroup>
          <InputGroupAddon align="inline-start">
            <SearchIcon aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label="搜索节点"
            placeholder="搜索节点或分类"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </InputGroup>
      </div>
      {groups.length === 0 && (
        <Empty className="studio-empty" role="status">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SearchXIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>未找到匹配的节点</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
      {groups.map(([label, indices]) => {
        // Folding is user state; typing a query expands matching groups without
        // rewriting that state, so clearing the query restores the folded groups.
        const expanded = !!search || !folded.includes(label);
        return (
          <Collapsible
            key={label}
            open={expanded}
            onOpenChange={() => {
              if (!search) onToggle(label);
            }}
            className="studio-node-group min-w-0"
          >
            <h4 className="m-0 text-xs font-semibold text-muted-foreground">
              <CollapsibleTrigger
                disabled={!!search}
                className={cn(
                  'flex w-full items-center gap-1.5 py-0.5 text-left',
                  search ? 'cursor-default' : 'cursor-pointer',
                )}
              >
                {!search &&
                  (expanded ? (
                    <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
                  ) : (
                    <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
                  ))}
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <Badge
                  variant="secondary"
                  className="studio-count h-[17px] min-w-[18px] rounded-full bg-accent px-1.5 text-[10.5px] font-semibold tabular-nums text-muted-foreground"
                >
                  {indices.length}
                </Badge>
              </CollapsibleTrigger>
            </h4>
            <CollapsibleContent>
              <ItemGroup className="studio-node-list mt-1.5 grid grid-cols-2 gap-1.5">
                {indices.map((index) => (
                  <li
                    key={index}
                    role="listitem"
                    className={cn('flex min-w-0', indices.length === 1 && 'col-span-full')}
                  >
                    <Item
                      render={
                        <button
                          type="button"
                          draggable={!!dragType && !disabled}
                          disabled={disabled}
                          onDragStart={(event) => {
                            if (disabled || !dragType) {
                              event.preventDefault();
                              return;
                            }
                            event.dataTransfer.setData(dragType, String(items[index].index ?? index));
                          }}
                          onClick={() => {
                            if (!disabled) items[index].add();
                          }}
                        />
                      }
                      variant="interactive"
                      size="xs"
                      className="studio-node-item min-w-0 flex-nowrap justify-between gap-1.5 px-2 py-1.5 text-left"
                    >
                      <span className="min-w-0 truncate">{items[index].title}</span>
                      {items[index].type && (
                        <small className="shrink-0 text-[10px] text-muted-foreground">
                          {items[index].type}
                        </small>
                      )}
                    </Item>
                  </li>
                ))}
              </ItemGroup>
            </CollapsibleContent>
          </Collapsible>
        );
      })}
    </div>
  );
}

export function CardPanel<T extends string>({
  id,
  label,
  teamView,
  tabs,
  activeTab,
  collapsed,
  panelRef,
  onTab,
  onCollapse,
  panels,
  children,
}: {
  id: string;
  label: string;
  teamView?: boolean;
  tabs: readonly CardPanelTab<T>[];
  activeTab: T;
  collapsed: boolean;
  panelRef: RefObject<HTMLElement | null>;
  onTab: (tab: T) => void;
  onCollapse: () => void;
  /** Per-tab content kept mounted; when omitted, `children` is the active tab only. */
  panels?: Partial<Record<T, ReactNode>>;
  children?: ReactNode;
}) {
  // The active panel keeps the historical `#<id>-body` anchor and `.studio-card-body`
  // hook; hidden kept-mounted panels use stable unique anchors instead.
  const bodyId = (value: T) => (value === activeTab ? id + '-body' : id + '-body-' + value);
  const resize = usePanelResize({
    axis: 'horizontal',
    side: 'left',
    panel: panelRef,
    min: 260,
    max: 920,
    widthProperty: '--studio-card-width',
  });
  return (
    <Card
      ref={panelRef as RefObject<HTMLDivElement | null>}
      data-collapsed={collapsed}
      inert={collapsed}
      className={cn(
        'studio-card @container absolute top-[var(--studio-card-inset)] right-[var(--studio-card-inset)] bottom-[var(--studio-card-inset)] z-[15] flex w-[var(--studio-card-width,350px)] min-w-0 max-w-[calc(100%_-_24px)] flex-col gap-0 overflow-hidden rounded-[14px] border border-border bg-card py-0 shadow-[0_2px_6px_rgba(20,30,30,0.04),0_22px_54px_-26px_rgba(7,16,25,0.45)] transition-[opacity,visibility,transform] duration-[var(--studio-panel-duration,180ms)] ease-[cubic-bezier(0.22,0.61,0.36,1)] data-[collapsed=true]:pointer-events-none data-[collapsed=true]:invisible data-[collapsed=true]:opacity-0',
        'data-[tab=run]:w-[var(--studio-card-width,440px)]',
        'max-[1100px]:w-[min(var(--studio-card-width,350px),calc(100%_-_16px))] max-[1100px]:max-w-[calc(100%_-_16px)]',
        'min-[721px]:relative min-[721px]:top-auto min-[721px]:right-auto min-[721px]:bottom-auto min-[721px]:left-auto min-[721px]:flex-none min-[721px]:self-stretch min-[721px]:mt-[var(--studio-card-inset)] min-[721px]:mr-[var(--studio-card-inset)] min-[721px]:mb-[var(--studio-card-inset)] min-[721px]:ml-0 min-[721px]:max-w-[min(68%,calc(100%_-_300px))] min-[721px]:transition-[opacity,visibility,max-width,margin-right,border-inline-width] min-[721px]:data-[collapsed=true]:mr-0 min-[721px]:data-[collapsed=true]:max-w-0 min-[721px]:data-[collapsed=true]:border-x-0',
        'max-[720px]:w-[min(var(--studio-card-width,350px),calc(100%_-_16px))] max-[720px]:data-[collapsed=true]:translate-x-6 max-[720px]:[.studio-canvas-stage:has(>_.studio-bottom-restore)_~_&]:bottom-[var(--studio-bottom-restore-clearance)]',
      )}
      data-team={teamView}
      data-tab={activeTab}
      id={id}
      role="complementary"
      aria-label={label}
    >
      <PanelSeparator
        axis="horizontal"
        className="left-resize left-0 right-auto"
        label="调整卡片宽度"
        controls={id}
        handleRef={resize.handleRef}
        {...resize.handleProps}
      />
      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          if (value !== activeTab) onTab(value as T);
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-0"
      >
        <header className="studio-card-head flex flex-none items-center gap-1 border-b border-border bg-card py-[5px] pr-[5px] pl-[7px]">
          <TabsList className="studio-card-tabs min-w-0 flex-1" aria-label="卡片页签">
            {tabs.map((item) => {
              const Icon = typeof item.icon === 'string' ? undefined : item.icon;
              return (
                <TabsTrigger
                  key={item.id}
                  value={item.id}
                  id={id + '-tab-' + item.id}
                  aria-label={item.label}
                  title={item.title}
                  aria-controls={bodyId(item.id)}
                  className="min-w-0"
                >
                  {Icon && <Icon aria-hidden="true" data-icon="inline-start" />}
                  {/* ≤300px 只保留图标，与旧的卡片容器查询阈值一致。 */}
                  <span className="@max-[301px]:hidden">{item.label}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>
          <div className="studio-card-tools flex flex-none items-center">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="studio-icon-btn grid size-7 flex-none place-items-center rounded-[7px] bg-transparent p-0 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    aria-label="收起卡片"
                    onClick={onCollapse}
                  />
                }
              >
                <ChevronRightIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>收起卡片</TooltipContent>
            </Tooltip>
          </div>
        </header>
        {tabs.map((item) => {
          const active = item.id === activeTab;
          return (
            <TabsContent
              key={item.id}
              value={item.id}
              keepMounted
              id={bodyId(item.id)}
              className={cn(
                'flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain p-3',
                active && 'studio-card-body',
              )}
            >
              {panels ? panels[item.id] : active ? children : null}
            </TabsContent>
          );
        })}
      </Tabs>
    </Card>
  );
}
