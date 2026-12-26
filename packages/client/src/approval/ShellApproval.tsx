import { useEffect, useRef, useState } from 'react';
import type { Interaction, ShellApprovalDetails, ShellDecision } from '@weave/contracts';
import { TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from '@/components/ui/code-block';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { dialogFooterClass } from '@/components/patterns/dialog-layout';
import { request } from '../api/index';

export function ShellApproval({
  item,
  queued,
  online,
  forbidden,
  automatic,
  dismiss,
  refresh,
}: {
  item: Interaction;
  queued: number;
  online: boolean;
  forbidden: boolean;
  automatic: boolean;
  dismiss: () => void;
  refresh: () => void;
}) {
  const sending = useRef(false);
  const [busy, pending] = useState(false);
  const [allowRun, setAllowRun] = useState(false);
  const [error, problem] = useState('');
  const details = item.details as ShellApprovalDetails;
  const { open, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({ onClose: dismiss });

  useEffect(() => {
    if (!open) sending.current = false;
  }, [open]);

  async function answer(decision: ShellDecision) {
    if (sending.current || !online) return;
    sending.current = true;
    pending(true);
    problem('');
    try {
      await request('interactions/' + item.id + '/answer', { decision, expectedVersion: item.revision });
      refresh();
    } catch (error) {
      problem((error as Error).message);
      pending(false);
      sending.current = false;
      refresh();
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        className="shell-approval flex max-h-[90dvh] w-[min(550px,calc(100%-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[550px]"
        showCloseButton={false}
      >
        <DialogHeader className="flex flex-none flex-row items-center justify-between gap-2.5 px-7 pt-5 pb-3">
          <DialogTitle className="m-0 text-lg">需要执行终端命令</DialogTitle>
          <Button type="button" variant="outline" size="sm" autoFocus onClick={requestClose}>
            暂时收起
          </Button>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-7 pt-1 pb-4">
          <small className="text-xs text-muted-foreground">
            {[details.role, details.node, queued + ' 条待审批'].filter(Boolean).join(' · ')}
          </small>
          <CodeBlock size="sm">
            <CodeBlockContent wrap className="max-h-[32dvh]">{details.command}</CodeBlockContent>
            <CodeBlockActions>
              <CodeBlockCopyButton value={details.command} />
            </CodeBlockActions>
          </CodeBlock>
          <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-3.5 gap-y-1.5 text-sm">
            <dt className="text-muted-foreground">工作目录</dt>
            <dd className="m-0 wrap-anywhere">{details.cwd}</dd>
            <dt className="text-muted-foreground">执行方式</dt>
            <dd className="m-0 wrap-anywhere">
              {details.interpreter} · {details.background ? '后台' : '前台'}运行
            </dd>
            {details.background && (
              <>
                <dt className="text-muted-foreground">超时时间</dt>
                <dd className="m-0 wrap-anywhere">后台运行，无自动超时</dd>
              </>
            )}
            {!details.background && details.timeout != null && (
              <>
                <dt className="text-muted-foreground">超时时间</dt>
                <dd className="m-0 wrap-anywhere">{details.timeout / 1000} 秒</dd>
              </>
            )}
          </dl>
          <p className="m-0 text-sm">Shell 在本机执行。免审批模式无系统级隔离。</p>
          {!online && (
            <p role="status" className="m-0 text-xs text-warning">
              正在重新连接，恢复后可继续审批。
            </p>
          )}
          {queued > 1 && <p className="m-0 text-sm">队列中的其他命令仍需要逐条审批。</p>}
          {forbidden && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>此工作区禁止执行 Shell。</AlertDescription>
            </Alert>
          )}
          {error && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {automatic ? (
            <p className="m-0 text-sm">后续 Shell 命令已免审批。这条命令已在队列中，仍需单独允许或拒绝。</p>
          ) : (
            <Field orientation="horizontal">
              <Checkbox
                id="shell-allow-run"
                checked={allowRun}
                disabled={busy || forbidden}
                aria-label="本次运行后续 Shell 命令无需审批"
                onCheckedChange={(checked) => setAllowRun(checked)}
              />
              <FieldLabel htmlFor="shell-allow-run" className="font-normal">
                本次运行后续 Shell 命令无需审批
              </FieldLabel>
            </Field>
          )}
        </div>
        <DialogFooter className={dialogFooterClass}>
          <Button
            type="button"
            variant="destructive"
            disabled={!online || busy}
            onClick={() => answer('reject')}
          >
            拒绝
          </Button>
          <Button
            type="button"
            disabled={!online || busy || forbidden}
            onClick={() => answer(!automatic && allowRun ? 'approve_run' : 'approve')}
          >
            {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
            允许执行
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
