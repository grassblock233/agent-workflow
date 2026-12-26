import { useEffect, useState } from 'react';
import type { ToolLibrary as Catalog } from '@weave/contracts';
import {
  ArrowRightIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  ClipboardCheckIcon,
  DatabaseIcon,
  FileTextIcon,
  FolderIcon,
  ListChecksIcon,
  MessageSquareTextIcon,
  MessagesSquareIcon,
  NetworkIcon,
  PlayIcon,
  SearchIcon,
  ShieldCheckIcon,
  TerminalIcon,
  UsersIcon,
  WrenchIcon,
  type LucideIcon,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemContent, ItemGroup } from '@/components/ui/item';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { request } from '../api/index';
import McpLibrary from './McpLibrary';
import SkillLibrary from './SkillLibrary';

type Tool = Catalog['tools'][number];
type TabId = 'tools' | 'skills' | 'mcp';

const icons: Record<string, LucideIcon> = {
  file: FolderIcon,
  shell: TerminalIcon,
  user: MessagesSquareIcon,
  memory: DatabaseIcon,
  team: UsersIcon,
  graph: NetworkIcon,
  discussion: MessageSquareTextIcon,
  spec: FileTextIcon,
  planning: ListChecksIcon,
  execution: PlayIcon,
  report: ClipboardCheckIcon,
  delivery: CircleCheckIcon,
};

function parametersOf(tool: Tool) {
  return Object.entries(
    (tool.parameters.properties ?? {}) as Record<string, unknown>,
  );
}

function ToolDetails({ tool, onClose }: { tool: Tool; onClose: () => void }) {
  const { open, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({ onClose });
  const properties = parametersOf(tool);
  const required = Array.isArray(tool.parameters.required)
    ? tool.parameters.required
    : [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[min(84dvh,720px)] w-[min(720px,calc(100%-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[720px]"
      >
        <DialogHeader className="flex-none gap-1.5 px-5 pt-4 pb-2.5 pr-5">
          <DialogTitle>{tool.name}</DialogTitle>
          <DialogDescription className="wrap-anywhere">{tool.description}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-5 py-3">
          <section className="flex flex-col gap-1.5">
            <h3 className="text-sm font-semibold">启用条件</h3>
            <p className="wrap-anywhere text-sm text-muted-foreground">{tool.activation}</p>
          </section>
          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">参数</h3>
            {tool.example && (
              <p className="wrap-anywhere text-sm text-muted-foreground">{tool.example}</p>
            )}
            {!properties.length && <p className="text-sm text-muted-foreground">无参数</p>}
            <ItemGroup className="flex flex-col gap-2">
              {properties.map(([name, schema]) => {
                const fields =
                  schema && typeof schema === "object"
                    ? (schema as Record<string, unknown>)
                    : {};
                const { type, description, ...constraints } = fields;
                return (
                  <Item
                    key={name}
                    variant="muted"
                    className="lib-tool-param flex-col items-stretch gap-1.5 rounded-lg px-3 py-2.5"
                  >
                    <ItemContent className="min-w-0 gap-1">
                      <div className="lib-row-title flex flex-wrap items-center gap-1.5">
                        <code className="font-mono text-xs font-semibold">{name}</code>
                        {typeof type === "string" && (
                          <span className="lib-code font-mono text-xs text-muted-foreground">{type}</span>
                        )}
                        <Badge variant="secondary">
                          {required.includes(name) ? "必填" : "可选"}
                        </Badge>
                      </div>
                      {typeof description === "string" && (
                        <p className="wrap-anywhere text-sm text-muted-foreground">{description}</p>
                      )}
                      {(Object.keys(constraints).length > 0 ||
                        typeof type !== "string") && (
                        <Collapsible className="mt-1">
                          <CollapsibleTrigger
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="w-fit px-1.5 text-primary"
                              />
                            }
                          >
                            <ChevronDownIcon data-icon="inline-start" aria-hidden="true" />
                            查看参数约束
                          </CollapsibleTrigger>
                          <CollapsibleContent>
                            <pre className="mt-1.5 overflow-auto rounded-lg bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                              {JSON.stringify(schema, null, 2)}
                            </pre>
                          </CollapsibleContent>
                        </Collapsible>
                      )}
                    </ItemContent>
                  </Item>
                );
              })}
            </ItemGroup>
          </section>
          <section className="flex flex-col gap-1.5">
            <h3 className="text-sm font-semibold">单工具指导示例</h3>
            <pre className="overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
              {tool.guidance}
            </pre>
          </section>
        </div>
        <DialogFooter className="mx-0 mb-0 flex-none flex-row items-center justify-end gap-2 rounded-b-xl border-t bg-card px-5 py-3 sm:justify-end">
          <Button type="button" variant="outline" onClick={requestClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function ToolLibrary({ projectId, requestedTab, onRepairOpened }: {
  projectId: string;
  requestedTab?: 'skills' | 'mcp';
  onRepairOpened?: () => void;
}) {
  const [tab, setTab] = useState<TabId>('tools');
  const [visited, setVisited] = useState<ReadonlySet<TabId>>(() => new Set<TabId>(['tools']));

  function selectTab(next: string) {
    const value: TabId = next === 'skills' || next === 'mcp' ? next : 'tools';
    setTab(value);
    setVisited((current) => (current.has(value) ? current : new Set([...current, value])));
  }

  useEffect(() => {
    if (!requestedTab) return;
    selectTab(requestedTab);
    onRepairOpened?.();
    // Only react to repair requests; selecting tabs manually does not re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedTab, onRepairOpened]);

  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [search, setSearch] = useState("");
  const [group, setGroup] = useState("");
  const [selected, select] = useState<Tool>();
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void request<Catalog>("tool-library", undefined, "GET", controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setCatalog(next);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError((cause as Error).message);
      });
    return () => controller.abort();
  }, [attempt]);
  const query = search.trim().toLowerCase();
  const groups = catalog?.groups
    .filter(({ id }) => !group || group === id)
    .map(({ id, label }) => ({
      id,
      label,
      tools: catalog.tools.filter(
        (tool) =>
          tool.group === id &&
          [tool.name, tool.description, label].some((s) =>
            s.toLowerCase().includes(query),
          ),
      ),
    }))
    .filter(({ tools }) => tools.length > 0);
  const groupItems = [
    { value: "", label: "全部分组" },
    ...(catalog?.groups.map(({ id, label }) => ({ value: id, label })) ?? []),
  ];
  const totalTools = groups?.reduce((sum, row) => sum + row.tools.length, 0) ?? 0;

  return (
    <div className="lib-page lib-tool-page flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto bg-background p-5 text-[13px] leading-relaxed text-foreground wrap-anywhere sm:px-8 sm:py-7">
      <div className="mx-auto flex w-full max-w-[1180px] shrink-0 flex-col gap-4">
        <header className="lib-head flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1 basis-[420px]">
            <h1 className="text-2xl font-semibold tracking-tight">能力库</h1>
            <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
              管理内置工具、工程技能与 MCP 服务；实际可用范围取决于角色绑定、工程授权和运行阶段。
            </p>
          </div>
        </header>
        <Tabs value={tab} onValueChange={(value) => selectTab(String(value))} className="flex flex-col gap-3">
          <TabsList variant="line" aria-label="能力库页签" className="w-fit gap-2">
            <TabsTrigger value="tools" className="gap-1.5 px-2">
              <WrenchIcon aria-hidden="true" />
              内置工具
            </TabsTrigger>
            <TabsTrigger value="skills" className="gap-1.5 px-2">
              <FileTextIcon aria-hidden="true" />
              Skills
            </TabsTrigger>
            <TabsTrigger value="mcp" className="gap-1.5 px-2">
              <NetworkIcon aria-hidden="true" />
              MCP 服务
            </TabsTrigger>
          </TabsList>
          <TabsContent value="tools" keepMounted className="flex flex-col gap-4 outline-none">
            {catalog && (
              <div className="cap-bar flex flex-wrap items-center gap-2">
                <InputGroup className="cap-search max-w-sm flex-1 basis-52">
                  <InputGroupAddon align="inline-start">
                    <SearchIcon aria-hidden="true" />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="search"
                    aria-label="搜索工具"
                    placeholder="搜索名称、用途或分组"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </InputGroup>
                <Select
                  items={groupItems}
                  value={group}
                  onValueChange={(value) => setGroup(typeof value === "string" ? value : "")}
                >
                  <SelectTrigger aria-label="工具分组" className="w-44">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent alignItemWithTrigger={false} side="bottom">
                    <SelectGroup>
                      {groupItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <span className="cap-summary text-sm text-muted-foreground">共 {totalTools} 个工具</span>
              </div>
            )}
            {error && (
              <Alert variant="destructive">
                <AlertDescription className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 wrap-anywhere">读取能力库失败：{error}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => retry(attempt + 1)}
                  >
                    重试
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {!error && !catalog && (
              <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner aria-hidden="true" />正在加载能力库…
              </div>
            )}
            {groups?.map(({ id, label, tools }) => {
              const GroupIcon = icons[id] ?? WrenchIcon;
              return (
                <section className="lib-section flex min-w-0 flex-col gap-3" key={id}>
                  <header className="lib-section-head flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h2 className="flex items-center gap-2 text-base font-semibold">
                      {label}
                      <Badge variant="secondary" className="tabular-nums">
                        {tools.length}
                      </Badge>
                    </h2>
                  </header>
                  <div className="lib-tool-cards grid grid-cols-[repeat(auto-fill,minmax(min(310px,100%),1fr))] gap-4">
                    {tools.map((tool) => (
                      <Card size="sm" className="cap-tool gap-0 p-0" key={tool.id}>
                        <CardHeader className="flex flex-row items-center gap-2 px-4 pt-4 pb-0">
                          <GroupIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
                          <CardTitle className="font-mono text-sm font-semibold">{tool.name}</CardTitle>
                          <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                            {parametersOf(tool).length} 个参数
                          </span>
                        </CardHeader>
                        <CardContent className="flex flex-col px-4 py-3">
                          <p className="line-clamp-3 text-sm text-muted-foreground">{tool.description}</p>
                        </CardContent>
                        <CardFooter className="mt-auto flex flex-wrap items-start gap-2 text-xs text-muted-foreground">
                          <span title="启用条件" role="img" aria-label="启用条件" className="mt-0.5 shrink-0 text-primary">
                            <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
                          </span>
                          <span className="min-w-0 flex-1 wrap-anywhere">{tool.activation}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            aria-label={"查看详情 " + tool.name}
                            aria-haspopup="dialog"
                            className="ml-auto shrink-0 text-primary"
                            onClick={() => select(tool)}
                          >
                            查看详情
                            <ArrowRightIcon data-icon="inline-end" aria-hidden="true" />
                          </Button>
                        </CardFooter>
                      </Card>
                    ))}
                  </div>
                </section>
              );
            })}
            {groups?.length === 0 && (
              <Empty className="lib-empty text-foreground" role="status">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <WrenchIcon aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>{query || group ? "没有匹配的工具" : "暂无工具"}</EmptyTitle>
                  {(query || group) && (
                    <EmptyDescription>请调整搜索词或切换工具分组。</EmptyDescription>
                  )}
                </EmptyHeader>
                {(query || group) && (
                  <EmptyContent>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setSearch("");
                        setGroup("");
                      }}
                    >
                      清除筛选
                    </Button>
                  </EmptyContent>
                )}
              </Empty>
            )}
          </TabsContent>
          {visited.has("skills") && (
            <TabsContent value="skills" keepMounted className="flex flex-col gap-4 outline-none">
              <SkillLibrary projectId={projectId} />
            </TabsContent>
          )}
          {visited.has("mcp") && (
            <TabsContent value="mcp" keepMounted className="flex flex-col gap-4 outline-none">
              <McpLibrary projectId={projectId} />
            </TabsContent>
          )}
        </Tabs>
      </div>
      {selected && (
        <ToolDetails tool={selected} onClose={() => select(undefined)} />
      )}
    </div>
  );
}
