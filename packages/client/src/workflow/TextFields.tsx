import { useRef, useState } from 'react';
import { cn } from 'cn';
import { ArrowDownIcon, ArrowUpIcon, FolderOpenIcon, MaximizeIcon, PlusIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FieldDescription, FieldGroup, FieldLegend, FieldSet } from '@/components/ui/field';
import DirectoryDialog from '../projects/DirectoryDialog';
import type { TextPort } from '@weave/workflow/graph';
import type { Catalog, Values, Workspace } from '@weave/contracts';
import {
  CheckboxField,
  NumberField,
  SelectField,
  TextAreaField,
  TextField,
  type FieldOption,
} from './PropertiesFields';

const SECTION = 'border-x-0 border-t border-b-0 border-border px-0 pt-3 pb-0';

export function InputBody({
  label,
  value,
  description,
  patch,
}: {
  label: string;
  value: string;
  description: string;
  patch: (fields: Values) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <TextField label="说明" value={description} onChange={(next) => patch({ description: next })} />
      <TextAreaField label={label} value={value} rows={8} onChange={(next) => patch({ value: next })} />
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        onClick={() => setExpanded(true)}
      >
        <MaximizeIcon data-icon="inline-start" />
        放大编辑
      </Button>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="w-[min(80vw,900px)] max-w-[min(80vw,900px)]">
          <DialogHeader>
            <DialogTitle>{'放大编辑' + label}</DialogTitle>
            <DialogDescription>在更大的编辑区修改内容，修改会立即写回节点配置。</DialogDescription>
          </DialogHeader>
          <TextAreaField
            label={`完整${label}`}
            value={value}
            rows={22}
            onChange={(next) => patch({ value: next })}
            className="min-h-0"
            textareaClassName="resize-y"
          />
          <DialogFooter>
            <Button type="button" onClick={() => setExpanded(false)}>
              完成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function PortFields({
  list,
  merge,
  change,
  remove,
  className,
}: {
  list: TextPort[];
  merge?: boolean;
  change: (list: TextPort[]) => void;
  remove?: (id: string, target?: string) => void;
  className?: string;
}) {
  const [replacement, select] = useState<Record<string, string>>({});
  return (
    <FieldSet className={cn('min-w-0 gap-3', className)}>
      <FieldLegend variant="label">文本端口</FieldLegend>
      {list.map((p, i) => {
        function patch(fields: Partial<TextPort>) {
          const next = { ...p, ...fields };
          if (next.default === undefined) delete next.default;
          change(list.map((q) => (q === p ? next : q)));
        }
        function move(to: number) {
          const next = list.slice();
          next.splice(i, 1);
          next.splice(to, 0, p);
          change(next);
        }
        const replacementOptions: FieldOption[] = [
          { value: '', label: '同时断开' },
          ...list
            .filter((q) => q !== p)
            .map((q) => ({ value: q.id, label: '改接到 ' + q.label })),
        ];
        return (
          <FieldSet
            className="port-editor grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-3 rounded-lg border border-border p-3"
            key={p.id}
          >
            <TextField label="端口名称" value={p.label} onChange={(value) => patch({ label: value })} />
            <TextField
              label="说明"
              value={p.description ?? ''}
              onChange={(value) => patch({ description: value })}
            />
            {!merge && (
              <>
                <div className="col-span-full flex flex-wrap items-center gap-3">
                  <CheckboxField
                    label="必填"
                    checked={p.required !== false}
                    onChange={(checked) => patch({ required: checked })}
                  />
                  <CheckboxField
                    label="设置默认值"
                    checked={p.default !== undefined}
                    onChange={(checked) => patch({ default: checked ? '' : undefined })}
                  />
                </div>
                {p.default !== undefined && (
                  <TextAreaField
                    label="默认正文"
                    value={p.default}
                    onChange={(value) => patch({ default: value })}
                    className="col-span-full"
                  />
                )}
              </>
            )}
            {list.length > 1 && (
              <div className="col-span-full flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="xs" disabled={!i} onClick={() => move(i - 1)}>
                  <ArrowUpIcon data-icon="inline-start" />
                  上移
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={i === list.length - 1}
                  onClick={() => move(i + 1)}
                >
                  <ArrowDownIcon data-icon="inline-start" />
                  下移
                </Button>
              </div>
            )}
            {remove && (
              <div className="port-removal col-span-full flex flex-wrap items-end gap-2">
                <SelectField
                  className="min-w-0 flex-1 basis-[132px]"
                  label="删除时的连线"
                  value={replacement[p.id] ?? ''}
                  options={replacementOptions}
                  onChange={(value) => select({ ...replacement, [p.id]: value })}
                />
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => remove(p.id, replacement[p.id] || undefined)}
                >
                  删除端口
                </Button>
              </div>
            )}
          </FieldSet>
        );
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        onClick={() => {
          let i = list.length + 1;
          while (list.some((p) => p.label.trim() === '正文 ' + i)) i++;
          change([...list, { id: 'p-' + crypto.randomUUID(), label: '正文 ' + i }]);
        }}
      >
        <PlusIcon data-icon="inline-start" />
        添加端口
      </Button>
    </FieldSet>
  );
}

type ToolParameter = { type?: string; minimum?: number; maximum?: number };
const LITERAL_TYPES = ['string', 'integer', 'number', 'boolean'];

export function ToolFields({
  form,
  params,
  change,
  connected,
  nodeId,
  sources,
  workspace,
}: {
  form: Values;
  params: Values;
  change: (v: Values) => void;
  connected: Record<string, boolean>;
  nodeId?: string;
  sources: Record<string, string>;
  workspace?: Workspace;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  return (
    <FieldGroup className="gap-3">
      {Object.entries((form.properties ?? {}) as Record<string, ToolParameter>).map(([key, schema]) => {
        const initialNumber = Math.min(schema.maximum ?? Infinity, Math.max(schema.minimum ?? -Infinity, 0));
        const binding = params[key] as { source: string; value?: unknown } | undefined;
        const required = (form.required as string[] | undefined)?.includes(key);
        const label = ({ path: '路径', content: '正文' } as Record<string, string>)[key] ?? key;
        const sourceOptions: FieldOption[] = [
          { value: '', label: '未设置' },
          { value: 'edge', label: '连线' },
          ...(LITERAL_TYPES.includes(schema.type ?? '')
            ? [{ value: 'literal', label: '固定值' }]
            : []),
        ];
        function update(source: string, value?: unknown) {
          const next = { ...params };
          if (!source) delete next[key];
          else next[key] = source === 'edge' ? { source } : { source, value };
          change(next);
        }
        return (
          <FieldSet
            key={key}
            data-tool-node={nodeId}
            data-tool-parameter={nodeId ? key : undefined}
            className="grid gap-2.5 rounded-lg border border-border p-3"
          >
            <FieldLegend variant="label">
              {label} {required ? '（必填）' : ''}
            </FieldLegend>
            <SelectField
              label="参数来源"
              value={binding?.source ?? ''}
              options={sourceOptions}
              onChange={(source) =>
                update(
                  source,
                  schema.type === 'boolean' ? false : schema.type === 'string' ? '' : initialNumber,
                )
              }
            />
            {connected[key] && (
              <FieldDescription>来自 {sources[key] || key} · 更改来源需确认断开</FieldDescription>
            )}
            {key === 'path' && workspace && (
              <>
                <FieldDescription className="wrap-anywhere">
                  授权目录 · {workspace.path}（{workspace.write === false ? '只读' : '按工具授权执行'}）
                </FieldDescription>
                <FieldDescription>相对路径从工程根目录解析。选择目录不会授予权限。</FieldDescription>
                {binding?.source === 'literal' && (
                  <Button
                    ref={trigger}
                    type="button"
                    variant="outline"
                    size="sm"
                    className="self-start"
                    onClick={() => setPicking(true)}
                  >
                    <FolderOpenIcon data-icon="inline-start" />
                    选择路径
                  </Button>
                )}
                {picking && (
                  <DirectoryDialog
                    trigger={trigger}
                    initialPath={workspace.path}
                    title="选择文件所在目录"
                    description="保留当前文件名。未填文件名时，请选定目录后补齐。"
                    onClose={() => setPicking(false)}
                    onSelect={(dir) => {
                      const root = workspace.path.replace(/[\\/]+$/, '');
                      if (dir !== root && !dir.startsWith(root + '/') && !dir.startsWith(root + '\\'))
                        throw Error('请选择工程授权目录内的文件夹。');
                      const relative = dir
                        .slice(root.length)
                        .replace(/^[\\/]+/, '')
                        .replaceAll('\\', '/');
                      const filename = String(binding?.value ?? '')
                        .split(/[\\/]/)
                        .at(-1);
                      update('literal', (relative ? relative + '/' : '') + (filename || ''));
                    }}
                  />
                )}
              </>
            )}
            {binding?.source === 'literal' &&
              (schema.type === 'integer' || schema.type === 'number' ? (
                <NumberField
                  label={label}
                  value={typeof binding.value === 'number' ? binding.value : initialNumber}
                  toolParameter={schema}
                  onChange={(value) => update('literal', value)}
                />
              ) : schema.type === 'boolean' ? (
                <CheckboxField
                  label={label}
                  checked={!!binding.value}
                  onChange={(checked) => update('literal', checked)}
                />
              ) : (
                <TextAreaField
                  label={label}
                  value={String(binding.value ?? '')}
                  onChange={(value) => update('literal', value)}
                />
              ))}
          </FieldSet>
        );
      })}
    </FieldGroup>
  );
}

/** 判断/Agent 模型下拉选项：工程默认 → 当前不可用项 → 目录模型，顺序与去重保持原行为。 */
export function decisionModelOptions(
  models: Catalog['models'],
  current?: unknown,
): FieldOption[] {
  const options: FieldOption[] = [{ value: '', label: '工程默认' }];
  if (current && !models.some((m) => m.id === current)) {
    options.push({ value: String(current), label: String(current) + '（不可用）' });
  }
  for (const model of models) options.push({ value: model.id, label: model.value.name });
  return options;
}

const COMPARE_OPS = ['contains', 'eq', 'ne'];

export function DecisionFields({
  config,
  models,
  patch,
  className,
}: {
  config: Values;
  models: Catalog['models'];
  patch: (value: Values) => void;
  className?: string;
}) {
  const inputs = config.inputs as TextPort[];
  const choices: FieldOption[] = inputs.map((p) => ({ value: p.id, label: p.label }));
  const predicate = config.predicate as Values;
  const compare = (op: string) => COMPARE_OPS.includes(op);
  return (
    <FieldSet className={cn('grid min-w-0 gap-3', className)}>
      <FieldLegend variant="label">二元判断</FieldLegend>
      {config.mode === 'judge' ? (
        <>
          <TextAreaField
            label="判断问题"
            value={String(config.question ?? '')}
            onChange={(question) => patch({ question })}
          />
          <SelectField
            label="模型"
            value={String(config.model ?? '')}
            options={decisionModelOptions(models, config.model)}
            onChange={(model) => patch({ model: model || undefined })}
          />
          <SelectField
            label="格式重试次数"
            value={String(Number(config.retries ?? 1))}
            options={[0, 1, 2, 3].map((n) => ({ value: String(n), label: String(n) }))}
            onChange={(retries) => patch({ retries: Number(retries) })}
          />
          <FieldDescription>仅使用本次输入，无工具和历史。无法判断时请求人工裁决。</FieldDescription>
        </>
      ) : (
        <>
          <SelectField
            label="判断输入"
            value={String(predicate.input ?? '')}
            options={choices}
            onChange={(input) => patch({ predicate: { ...predicate, input } })}
          />
          <SelectField
            label="比较方式"
            value={String(predicate.op ?? '')}
            options={[
              { value: 'exists', label: '已提供' },
              { value: 'empty', label: '为空' },
              { value: 'nonempty', label: '非空' },
              { value: 'eq', label: '等于' },
              { value: 'ne', label: '不等于' },
              { value: 'contains', label: '包含' },
            ]}
            onChange={(op) => {
              patch({
                predicate: {
                  input: predicate.input,
                  op,
                  ...(compare(op) ? { value: predicate.value ?? '' } : {}),
                },
              });
            }}
          />
          {compare(String(predicate.op)) && (
            <TextAreaField
              label="比较正文"
              value={String(predicate.value ?? '')}
              onChange={(value) => patch({ predicate: { ...predicate, value } })}
            />
          )}
        </>
      )}
      <SelectField
        label="透传来源"
        value={String(config.passThrough ?? (inputs.length === 1 ? inputs[0].id : ''))}
        options={choices}
        placeholder="选择输入"
        onChange={(passThrough) => patch({ passThrough })}
      />
    </FieldSet>
  );
}

function roleModelOptions(catalog: Catalog, value: string | undefined): FieldOption[] {
  const options: FieldOption[] = [
    { value: '', label: '工程默认' },
    { value: '$role', label: '跟随角色' },
  ];
  if (value && value !== '$role' && !catalog.models.some((m) => m.id === value)) {
    options.push({ value, label: value + '（不可用）' });
  }
  for (const row of catalog.models) options.push({ value: row.id, label: row.value.name });
  return options;
}

export function DiscussionFields({
  config,
  catalog,
  patch,
}: {
  config: Values;
  catalog: Catalog;
  patch: (fields: Values) => void;
}) {
  const participants = (config.participants ?? []) as string[];
  const follows = (config.participantFollowRoles ?? []) as string[];
  const models = (config.participantModels ?? {}) as Record<string, string>;
  const roles = catalog['agent-templates'];
  return (
    <>
      <FieldSet
        className={cn(
          'discussion-grid grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-3',
          SECTION,
        )}
      >
        <FieldLegend variant="label">
          {config.name === 'review-panel'
            ? '审查团审查'
            : config.preset === 'requirement'
              ? '需求讨论'
              : '群聊讨论'}
        </FieldLegend>
        <SelectField
          label="主持人"
          value={String(config.host)}
          options={roles.map((row) => ({ value: row.id, label: row.value.name }))}
          onChange={(host) => patch({ host })}
        />
        <SelectField
          label="主持模型"
          value={config.followRole ? '$role' : String(config.model ?? '')}
          options={roleModelOptions(
            catalog,
            config.followRole ? '$role' : (config.model as string | undefined),
          )}
          onChange={(id) =>
            patch({
              followRole: id === '$role' || undefined,
              model: id === '$role' ? undefined : id || undefined,
            })
          }
        />
      </FieldSet>
      <FieldSet
        className={cn(
          'discussion-grid grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-3',
          SECTION,
        )}
      >
        <FieldLegend variant="label">讨论限制</FieldLegend>
        {(
          [
            ['members', '成员上限', 8],
            [
              'minSpeakers',
              '每题最少发言人数',
              config.preset === 'requirement' || config.name === 'review-panel' ? 2 : 1,
            ],
            ['rounds', '每题发言上限', 12],
            ['maxTopics', '议题上限', 20],
          ] as const
        ).map(([key, label, initial]) => (
          <NumberField
            key={key}
            label={label}
            value={Number(config[key] ?? initial)}
            onChange={(value) => patch({ [key]: value })}
          />
        ))}
      </FieldSet>
      <Collapsible className={cn('discussion-roles', SECTION)} defaultOpen>
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto w-full justify-between px-0 py-1 font-medium hover:bg-transparent"
            />
          }
        >
          允许邀请的角色{' '}
          <span className="text-xs font-normal text-muted-foreground">
            已选 {roles.filter(({ id }) => participants.includes(id)).length} / {roles.length}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent keepMounted className="mt-2 flex flex-col gap-2">
          {roles.map(({ id, value }) => {
            const enabled = participants.includes(id);
            function model(model: string) {
              const next = { ...models };
              if (model) next[id] = model;
              else delete next[id];
              return next;
            }
            const current = follows.includes(id) ? '$role' : models[id];
            return (
              <div
                className={cn(
                  'discussion-role flex flex-wrap items-center gap-2 rounded-md p-1',
                  enabled && 'bg-muted',
                )}
                key={id}
              >
                <CheckboxField
                  label={value.name}
                  checked={enabled}
                  onChange={() =>
                    patch({
                      participants: enabled
                        ? participants.filter((v) => v !== id)
                        : participants.concat(id),
                      participantModels: enabled ? model('') : models,
                      participantFollowRoles: follows.filter((p) => p !== id),
                    })
                  }
                />
                {enabled && (
                  <SelectField
                    className="min-w-0 flex-1 basis-[132px]"
                    label={value.name + ' 模型'}
                    value={current ?? ''}
                    options={roleModelOptions(catalog, current)}
                    onChange={(v) =>
                      patch({
                        participantModels: model(v === '$role' ? '' : v),
                        participantFollowRoles: [
                          ...follows.filter((p) => p !== id),
                          ...(v === '$role' ? [id] : []),
                        ],
                      })
                    }
                  />
                )}
              </div>
            );
          })}
        </CollapsibleContent>
      </Collapsible>
    </>
  );
}

export function SupervisorFields({
  config,
  catalog,
  patch,
}: {
  config: Values;
  catalog: Catalog;
  patch: (changes: Values) => void;
}) {
  return (
    <>
      <FieldSet className={cn('grid min-w-0 gap-3', SECTION)}>
        <FieldLegend variant="label">团队执行</FieldLegend>
        <CheckboxField
          label="逐版确认计划"
          checked={config.confirm !== false}
          onChange={(checked) => patch({ confirm: checked })}
        />
        {(
          [
            ['members', '成员上限', 6],
            ['concurrency', '并发任务上限', 4],
            ['wakes', '消息唤醒额度', 16],
          ] as const
        ).map(([key, label, value]) => (
          <NumberField
            key={key}
            label={label}
            min={key === 'wakes' ? 0 : 1}
            value={Number(config[key] ?? value)}
            onChange={(next) => patch({ [key]: next })}
          />
        ))}
      </FieldSet>
      {(['participants', 'models'] as const).map((key) => {
        const selected = (config[key] as string[]) ?? (key === 'participants' ? ['executor'] : []);
        const rows = key === 'participants' ? catalog['agent-templates'] : catalog.models;
        return (
          <FieldSet key={key} className={cn('min-w-0 gap-3', SECTION)}>
            <FieldLegend variant="label">
              {key === 'participants' ? '可派成员模板' : '可选成员模型'}
            </FieldLegend>
            <FieldGroup className="gap-2">
              {rows.map((row) => (
                <CheckboxField
                  key={row.id}
                  label={row.value.name}
                  checked={selected.includes(row.id)}
                  onChange={(checked) =>
                    patch({
                      [key]: checked
                        ? [...selected, row.id]
                        : selected.filter((id) => id !== row.id),
                    })
                  }
                />
              ))}
            </FieldGroup>
          </FieldSet>
        );
      })}
    </>
  );
}
