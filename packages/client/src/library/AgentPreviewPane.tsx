import { useId } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import type { PromptPreviewRequest } from '@weave/contracts';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Textarea } from '@/components/ui/textarea';
import PromptPreview from './PromptPreview';

/**
 * 预览页签：提示词预览与高级 JSON 编辑。草稿文本、错误与「打开时刷新」语义由
 * AgentEditor 持有；这里只负责折叠面板与字段呈现。
 */
export function AgentPreviewPane({
  projectId,
  value,
  errors,
  advancedText,
  advancedError,
  busy,
  onAdvancedTextChange,
  onRefreshAdvanced,
  onApplyAdvanced,
}: {
  projectId: string;
  value: PromptPreviewRequest;
  errors: string[];
  advancedText: string;
  advancedError: string;
  busy: boolean;
  onAdvancedTextChange: (value: string) => void;
  onRefreshAdvanced: () => void;
  onApplyAdvanced: () => void;
}) {
  const advancedId = useId();
  return (
    <>
      {errors.length ? (
        <p className="text-xs text-muted-foreground">{errors.join(' ')}</p>
      ) : (
        <PromptPreview projectId={projectId} value={value} />
      )}
      <Collapsible
        className="advanced agent-advanced flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-muted/40 p-2.5"
        onOpenChange={(open) => {
          // 打开时先按当前画布刷新文本，避免旧文本与画布编辑互相覆盖。
          if (open) onRefreshAdvanced();
        }}
      >
        <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 rounded-lg py-1 text-left text-sm font-medium hover:underline">
          <span>高级 JSON（查看/应用完整定义）</span>
          <ChevronDownIcon
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-180"
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-2">
          <FieldDescription>
            用于保留或编辑画布未暴露的字段，例如
            optionalTools、enableFinishTask、maxOutput、temperature、parallel、resultBudget、tags。
            画布编辑会保留原定义中的未知字段；应用 JSON 后画布按新定义刷新。
          </FieldDescription>
          <Field data-invalid={!!advancedError || undefined}>
            <FieldLabel htmlFor={advancedId} className="sr-only">
              Agent 完整定义 JSON
            </FieldLabel>
            <Textarea
              id={advancedId}
              aria-label="Agent 完整定义 JSON"
              className="code-field min-h-56 font-mono text-xs"
              rows={14}
              spellCheck={false}
              value={advancedText}
              disabled={busy}
              aria-invalid={!!advancedError || undefined}
              onChange={(event) => onAdvancedTextChange(event.target.value)}
            />
            <FieldError>{advancedError}</FieldError>
          </Field>
          <div className="row flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={onApplyAdvanced}
            >
              应用 JSON
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={onRefreshAdvanced}
            >
              读取当前画布
            </Button>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </>
  );
}
