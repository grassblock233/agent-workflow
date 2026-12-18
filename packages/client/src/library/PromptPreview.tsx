import { useEffect, useState } from 'react';
import type { PromptPreview as Preview, PromptPreviewRequest } from '@weave/contracts';
import { request } from '../api/index';

const sources = {
  base: '基础指导',
  role: '角色原文',
  capability: '能力指导',
  delivery: '交付指导',
};
export default function PromptPreview({
  projectId,
  value,
}: {
  projectId: string;
  value: PromptPreviewRequest;
}) {
  return (
    <PreviewForDraft key={JSON.stringify([projectId, value])} projectId={projectId} value={value} />
  );
}

function PreviewForDraft({ projectId, value }: { projectId: string; value: PromptPreviewRequest }) {
  const [attempt, submit] = useState(0);
  const [result, setResult] = useState<{
    preview?: Preview;
    error?: string;
  }>();
  const key = JSON.stringify(value);
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const preview = await request<Preview>(
          'projects/' + encodeURIComponent(projectId) + '/prompt-preview',
          JSON.parse(key),
          'POST',
          controller.signal,
        );
        if (!controller.signal.aborted) setResult({ preview });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ error: (error as Error).message });
      }
    };
    void load();
    return () => controller.abort();
  }, [projectId, attempt, key]);
  const pending = !!attempt && !result;
  return (
    <details className="stack">
      <summary>完整提示词预览</summary>
      <button
        type="button"
        disabled={!value.definition.systemPrompt.trim() || pending}
        onClick={() => {
          setResult(undefined);
          submit(result?.preview ? 0 : attempt + 1);
        }}
      >
        {pending ? '正在生成' : result?.preview ? '清除预览' : result?.error ? '重试' : '生成预览'}
      </button>
      {result?.error && <p role="alert">预览失败。{result.error}</p>}
      {result?.preview && (
        <>
          {result.preview.sections.map(({ id, source, text }) => (
            <details key={id} open={source === 'role'}>
              <summary>
                {sources[source]}
                {source === 'capability' ? ' · ' + id : ''}
              </summary>
              <pre className="library-tool-text">{text}</pre>
            </details>
          ))}
          {result.preview.environment.length > 0 && (
            <details>
              <summary>环境信息</summary>
              <pre className="library-tool-text">{result.preview.environment.join('\n')}</pre>
            </details>
          )}
          {result.preview.tools.length > 0 && (
            <p>可见工具 {result.preview.tools.map(({ name }) => name).join('、')}</p>
          )}
          {result.preview.initialTools && result.preview.initialTools.length > 0 && (
            <p>首轮工具 {result.preview.initialTools.join('、')}</p>
          )}
          {result.preview.skillCatalog && (
            <details>
              <summary>
                技能目录（{(result.preview.skillCatalog as { items?: unknown[] }).items?.length ?? 0}）
              </summary>
              <pre className="library-tool-text">
                {JSON.stringify(result.preview.skillCatalog, null, 2)}
              </pre>
            </details>
          )}
          {result.preview.mcpCatalog && (
            <details>
              <summary>MCP 能力</summary>
              <pre className="library-tool-text">
                {JSON.stringify(result.preview.mcpCatalog, null, 2)}
              </pre>
            </details>
          )}
          {result.preview.warnings.map((warning) => (
            <p key={warning} className="proj-hint">
              {warning}
            </p>
          ))}
        </>
      )}
    </details>
  );
}
