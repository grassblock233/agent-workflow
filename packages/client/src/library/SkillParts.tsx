import {
  FileTextIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  UploadIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { projectHash, projectPageHash } from '../projects/logic';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Item, ItemGroup } from '@/components/ui/item';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';

export type SkillItem = {
  skillKey: string;
  id: string;
  source: string;
  description: string;
  modelInvocable: boolean;
  userInvocable: boolean;
  enabled: boolean;
  writable: boolean;
  digest: string;
  references: number;
  alternatives?: { source: string; id: string; skillKey: string }[];
};
export type SkillList = {
  revision: string;
  complete: boolean;
  items: SkillItem[];
  diagnostics: { code: string; message: string }[];
};
export type SkillDetail = SkillItem & {
  content: string;
  files: { path: string; bytes: number; binary?: boolean }[];
  meta: Record<string, unknown>;
};
export type SkillReferences = {
  source: string;
  id: string;
  scope?: string;
  roles: { scope: 'project' | 'global' | 'builtin'; agentId: string; name?: string }[];
  nodes: {
    workflowId?: string;
    moduleId?: string;
    nodeId: string;
    path?: string[];
    template?: string;
    role?: { scope: string; agentId: string };
  }[];
  activeRuns: number;
};
export type Draft = { mode: 'new' | 'edit'; source: string; id: string; content: string; digest?: string };

const roleScopeText: Record<string, string> = {
  project: '工程专属',
  global: '用户全局',
  builtin: '内置',
};

export function roleScopeLabel(scope: string): string {
  return roleScopeText[scope] ?? scope;
}

export function nodeLocationLabel(node: SkillReferences['nodes'][number]): string {
  const where = node.workflowId
    ? '工作流 ' + node.workflowId
    : node.moduleId
      ? '模块 ' + node.moduleId
      : '工程';
  const path = node.path?.length ? ' › ' + node.path.join(' › ') : '';
  return where + path + ' · 节点 ' + node.nodeId;
}

/** 技能搜索与来源筛选、页面动作：搜索框用 InputGroup，来源用 Select。 */
export function SkillFilterBar({
  query,
  source,
  sources,
  onQueryChange,
  onSourceChange,
  onReload,
  onImport,
  onNew,
}: {
  query: string;
  source: string;
  sources: string[];
  onQueryChange: (value: string) => void;
  onSourceChange: (value: string) => void;
  onReload: () => void;
  onImport: () => void;
  onNew: () => void;
}) {
  const sourceItems = [
    { value: '', label: '全部来源' },
    ...sources.map((value) => ({ value, label: value })),
  ];
  return (
    <div className="cap-bar flex flex-wrap items-center gap-2">
      <InputGroup className="cap-search w-full max-w-xs">
        <InputGroupAddon align="inline-start">
          <SearchIcon aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label="搜索技能"
          placeholder="搜索名称或描述"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
        />
      </InputGroup>
      <Field className="w-auto min-w-36">
        <FieldLabel htmlFor="skill-source-filter" className="sr-only">
          技能来源
        </FieldLabel>
        <Select
          items={sourceItems}
          value={source}
          onValueChange={(value) => onSourceChange(String(value ?? ''))}
        >
          <SelectTrigger id="skill-source-filter" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {sourceItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>
      <div className="cap-actions ml-auto flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onReload}>
          <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
          刷新
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onImport}>
          <UploadIcon data-icon="inline-start" aria-hidden="true" />
          导入
        </Button>
        <Button type="button" size="sm" onClick={onNew}>
          <PlusIcon data-icon="inline-start" aria-hidden="true" />
          新建
        </Button>
      </div>
    </div>
  );
}

/** 技能列表：可点击行使用 Item（置于 ItemGroup），保留 `.lib-skill-list`/`.lib-skill-row` 钩子。 */
export function SkillListPane({
  list,
  items,
  filtered,
  selected,
  onSelect,
}: {
  list?: SkillList;
  items: SkillItem[];
  filtered: boolean;
  selected?: string;
  onSelect: (key: string) => void;
}) {
  return (
    <div className="cap-directory flex min-w-0 flex-col gap-2 rounded-[min(var(--radius-4xl),24px)] bg-card p-3 shadow-sm ring-1 ring-foreground/5">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        技能列表
        <Badge
          variant="secondary"
          className="studio-count h-[17px] min-w-[18px] rounded-full bg-accent px-1.5 text-[10.5px] font-semibold tabular-nums text-muted-foreground"
        >
          {items.length}
        </Badge>
      </h3>
      <ItemGroup className="lib-skill-list m-0 grid list-none gap-1 p-0 max-[900px]:max-h-60 max-[900px]:overflow-auto" aria-label="技能列表">
        {items.map((item) => (
          <Item
            key={item.skillKey}
            render={<button type="button" />}
            variant="interactive"
            size="xs"
            className={cn(
              'lib-skill-row flex-col items-stretch gap-1 text-left aria-[current=true]:bg-muted',
              selected === item.skillKey && 'active',
            )}
            aria-current={selected === item.skillKey ? 'true' : undefined}
            onClick={() => onSelect(item.skillKey)}
          >
            <strong className="flex items-center gap-1.5 text-sm font-medium">
              <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
              {item.id}
            </strong>
            <small className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Badge
                variant={item.enabled ? 'success' : 'secondary'}
                className="cap-state"
                data-enabled={item.enabled}
              >
                {item.enabled ? '启用' : '已禁用'}
              </Badge>
              {item.source} · 引用 {item.references}
              {(item.alternatives?.length ?? 0) > 0
                ? ' · 同名来源 ' + item.alternatives!.length
                : ''}
            </small>
          </Item>
        ))}
      </ItemGroup>
      {!items.length &&
        (list ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FileTextIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>{filtered ? '没有匹配的技能' : '还没有发现技能'}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="flex flex-col gap-2" role="status">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner aria-hidden="true" className="size-3.5" />
              正在加载技能…
            </span>
          </div>
        ))}
    </div>
  );
}

/** 技能详情：来源、引用、同名来源、文件正文与只读提示。 */
export function SkillDetailPane({
  detail,
  selectedItem,
  references,
  filePath,
  fileText,
  busy,
  projectId,
  onEdit,
  onDisable,
  onEnable,
  onDelete,
  onViewContent,
  onChooseAlternative,
  onReadFile,
}: {
  detail?: SkillDetail;
  selectedItem?: SkillItem;
  references?: SkillReferences;
  filePath: string;
  fileText: string;
  busy: boolean;
  projectId: string;
  onEdit: () => void;
  onDisable: () => void;
  onEnable: () => void;
  onDelete: () => void;
  onViewContent: () => void;
  onChooseAlternative: (skillKey: string) => void;
  onReadFile: (path: string) => void;
}) {
  return (
    <section className="lib-skill-detail flex min-w-0 flex-col gap-3 rounded-[min(var(--radius-4xl),24px)] bg-card p-5 shadow-sm ring-1 ring-foreground/5 max-[580px]:p-3.5" aria-label="技能详情">
      {!detail && (
        <Empty className="cap-placeholder grid gap-2.5 px-2 py-8 text-center text-muted-foreground">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FileTextIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>选择技能，查看正文、来源和引用。</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
      {detail && (
        <>
          <header className="lib-section-head flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">{detail.id}</h2>
            <Badge variant="secondary" className="lib-code font-mono text-xs">
              {detail.source}
            </Badge>
          </header>
          <p>{detail.description}</p>
          <p className="lib-hint text-xs text-muted-foreground">
            模型调用：{detail.modelInvocable ? '允许' : '禁止'} · 用户调用：{detail.userInvocable ? '允许' : '禁止'} ·
            摘要 {detail.digest.slice(0, 19)}… · 当前工程引用 {selectedItem?.references ?? detail.references ?? 0}
          </p>
          {selectedItem?.alternatives?.length ? (
            <div className="lib-hint flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>同名来源（按来源优先级使用 {detail.source}）：</span>
              {selectedItem.alternatives.map((alternative) => (
                <Button
                  key={alternative.skillKey}
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => onChooseAlternative(alternative.skillKey)}
                >
                  {alternative.source}/{alternative.id}
                </Button>
              ))}
            </div>
          ) : (
            <p className="lib-hint text-xs text-muted-foreground">没有同名来源冲突。</p>
          )}
          <div className="lib-toolbar flex flex-wrap items-center gap-2">
            {detail.writable && (
              <Button type="button" variant="outline" size="sm" onClick={onEdit}>
                编辑
              </Button>
            )}
            {detail.enabled ? (
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onDisable}>
                禁用
              </Button>
            ) : (
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onEnable}>
                启用
              </Button>
            )}
            {detail.writable && (
              <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={onDelete}>
                删除
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" onClick={onViewContent}>
              查看正文
            </Button>
          </div>
          {!detail.writable && (
            <p className="text-xs text-muted-foreground">
              该来源只读；可查看正文与附属文件，或在新技能中填写相同正文后保存到受管来源。
            </p>
          )}
          <section className="lib-section flex flex-col gap-2 border-t border-border pt-3.5" aria-label="技能引用">
            <h4 className="text-sm font-semibold">引用关系</h4>
            {references ? (
              <>
                <p className="text-xs text-muted-foreground">
                  当前工程引用：角色 {references.roles?.length ?? 0} · 工作流节点{' '}
                  {references.nodes?.length ?? 0} · 活动运行 {references.activeRuns ?? 0}
                </p>
                {references.roles?.map((role) => (
                  <p
                    key={role.scope + ':' + role.agentId}
                    className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                  >
                    角色 {role.name || role.agentId}（{roleScopeLabel(role.scope)}）{' '}
                    <a
                      className={buttonVariants({ variant: 'outline', size: 'xs' })}
                      href={'#' + projectPageHash(projectId, 'agents')}
                    >
                      打开角色库
                    </a>
                  </p>
                ))}
                {references.nodes?.map((node, index) => (
                  <p
                    key={index}
                    className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                  >
                    <span>
                      {nodeLocationLabel(node)}
                      {node.role ? ' · 角色 ' + node.role.agentId + '（' + roleScopeLabel(node.role.scope) + '）' : ''}
                      {node.template ? ' · 模板 ' + node.template : ''}
                    </span>
                    {node.workflowId && (
                      <a
                        className={buttonVariants({ variant: 'outline', size: 'xs' })}
                        href={'#' + projectHash(projectId, node.workflowId)}
                      >
                        打开工作流
                      </a>
                    )}
                  </p>
                ))}
                {(references.roles?.length ?? 0) +
                  (references.nodes?.length ?? 0) +
                  (references.activeRuns ?? 0) ===
                  0 && <p className="text-xs text-muted-foreground">当前工程没有角色或工作流引用。</p>}
                {(references.roles?.length ?? 0) > 0 || (references.nodes?.length ?? 0) > 0 ? (
                  <p className="lib-hint text-xs text-muted-foreground">
                    引用按当前角色与节点位置统计；角色按作用域与 ID 去重，节点按所在位置列出。
                  </p>
                ) : null}
                {(references.activeRuns ?? 0) > 0 && (
                  <p className="lib-hint text-xs text-muted-foreground">
                    活动运行 {references.activeRuns} 个：禁用后无法再加载该技能或读取其资源。
                  </p>
                )}
                <p className="lib-hint text-xs text-muted-foreground">
                  引用范围仅覆盖当前工程；本机共享来源可能被其他未打开工程引用。
                </p>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">正在读取引用关系…</p>
            )}
          </section>
          <h4 className="border-t border-border pt-3.5 text-sm font-semibold">技能文件</h4>
          {detail.files.length > 0 && (
            <ul className="lib-toolbar flex flex-wrap items-center gap-2" aria-label="技能文件">
              {detail.files.map((file) => (
                <li key={file.path}>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => onReadFile(file.path)}
                  >
                    {file.path}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {filePath !== 'SKILL.md' && fileText && (
            <p className="lib-hint text-xs text-muted-foreground">当前查看：{filePath}</p>
          )}
          <pre className="library-tool-text m-0 overflow-auto rounded-xl border border-border bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">{fileText || detail.content}</pre>
        </>
      )}
    </section>
  );
}
