import { useRef, useState, type RefObject } from 'react';
import { CircleCheckIcon, PlayIcon, TriangleAlertIcon } from 'lucide-react';
import type { ModelResource, Provider, Resource } from '@weave/contracts';
import { libraryApi } from '../api/library';
import { modelOptionLabel } from '../projects/logic';
import {
  dialogBodyClass,
  dialogFooterClass,
  dialogHeaderClass,
  dialogStatusClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';
import { stopShortcutPropagation } from '@/components/patterns/dialog-keyboard';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import {
  normalizeProviderTest,
  providerTestFromError,
  providerTestRequestText,
  type ProviderTestSummary,
} from './logic';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  provider: Resource<Provider>;
  models: Resource<ModelResource>[];
  initialModelId?: string;
  defaultModelId?: string;
  onClose: () => void;
};

export default function ProviderTestDialog({
  provider,
  models,
  initialModelId,
  defaultModelId,
  onClose,
}: Props) {
  const [modelId, setModelId] = useState(() => {
    if (initialModelId && models.some((model) => model.id === initialModelId)) return initialModelId;
    if (defaultModelId && models.some((model) => model.id === defaultModelId)) return defaultModelId;
    return models[0]?.id ?? '';
  });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProviderTestSummary>();
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { open, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });
  const modelItems = models.map((model) => ({
    value: model.id,
    label: modelOptionLabel(model),
  }));

  async function run() {
    if (busy || !modelId) return;
    setBusy(true);
    setProblem('');
    setResult(undefined);
    try {
      const payload = await libraryApi.testProvider(provider.id, modelId);
      setResult(normalizeProviderTest(payload));
    } catch (error) {
      setResult(providerTestFromError(error));
    } finally {
      setBusy(false);
    }
  }

  const selectedModel = models.find((model) => model.id === modelId);
  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        showCloseButton={false}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <DialogHeader className={dialogHeaderClass}>
          <DialogTitle>测试连接</DialogTitle>
          <DialogDescription>
            {provider.value.name} · {provider.value.baseURL} · {provider.value.protocol}
          </DialogDescription>
        </DialogHeader>
        <div className={dialogBodyClass}>
          {problem && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          )}
          <Alert variant="warning">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription>
              测试连接会向该供应商发送一次最小模型请求，可能产生少量费用。请求不会读取或显示已保存的凭据内容。
            </AlertDescription>
          </Alert>
          {models.length ? (
            <Field data-disabled={busy || undefined}>
              <FieldLabel htmlFor="lib-test-model">用于测试的模型</FieldLabel>
              <Select
                items={modelItems}
                value={modelId}
                disabled={busy}
                onValueChange={(value) => {
                  setModelId(String(value ?? ''));
                  setResult(undefined);
                }}
              >
                <SelectTrigger id="lib-test-model" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {modelItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <FieldDescription>
                凭据状态：
                {provider.value.available
                  ? '凭据可用'
                  : '缺少凭据（测试会直接报告缺少凭据，不会发送请求）'}
              </FieldDescription>
            </Field>
          ) : (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>
                该供应商下还没有模型。请先新建模型，再执行连接测试。
              </AlertDescription>
            </Alert>
          )}
          {result && (
            <Alert role="status" variant={result.ok ? 'success' : 'destructive'}>
              {result.ok ? (
                <CircleCheckIcon aria-hidden="true" />
              ) : (
                <TriangleAlertIcon aria-hidden="true" />
              )}
              <AlertTitle className="flex flex-wrap items-center gap-2">
                <span>{result.ok ? '连接成功' : result.label}</span>
                {result.code && <Badge variant="secondary">{result.code}</Badge>}
                {result.durationMs != null && (
                  <span className="text-xs font-normal text-muted-foreground">
                    {Math.round(result.durationMs)} ms
                  </span>
                )}
              </AlertTitle>
              <AlertDescription>
                <div>{result.message}</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  请求发送：{providerTestRequestText(result.requestSent)}
                  {selectedModel ? ' · 模型 ' + selectedModel.value.id : ''}
                </div>
              </AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter className={dialogFooterClass}>
          <p className={dialogStatusClass} role="status">
            {busy ? '正在测试连接…' : ''}
          </p>
          <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>
            关闭
          </Button>
          <Button type="button" disabled={busy || !modelId} onClick={() => void run()}>
            {busy ? (
              <Spinner data-icon="inline-start" aria-hidden="true" />
            ) : (
              <PlayIcon data-icon="inline-start" aria-hidden="true" />
            )}
            {busy ? '正在测试…' : result ? '重新测试' : '发送测试请求'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
