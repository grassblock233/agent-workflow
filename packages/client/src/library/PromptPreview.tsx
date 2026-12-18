import { useEffect, useState } from 'react';
import type { PromptPreview as Preview, PromptPreviewRequest } from '@weave/core/public';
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
  const [submitted, submit] = useState<string>();
  const [result, setResult] = useState<{
    key: string;
    preview?: Preview;
    error?: string;
  }>();
  const key = JSON.stringify(value);
  useEffect(() => {
    if (submitted !== key) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const preview = await request<Preview>(
          'projects/' + encodeURIComponent(projectId) + '/prompt-preview',
          JSON.parse(key),
          'POST',
          controller.signal,
        );
        if (!controller.signal.aborted) setResult({ key, preview });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ key, error: (error as Error).message });
      }
    };
    void load();
    return () => controller.abort();
  }, [projectId, submitted, key]);
  const fresh = result?.key === key ? result : undefined;
  return (
    <details className="stack">
      <summary>完整提示词预览</summary>
      <button
        type="button"
        disabled={!value.definition.systemPrompt.trim() || (submitted === key && !fresh)}
        onClick={() => {
          if (submitted === key) {
            setResult(undefined);
            submit(undefined);
          } else submit(key);
        }}
      >
        {submitted === key && !fresh ? '正在生成' : fresh ? '清除预览' : '生成预览'}
      </button>
      {fresh?.error && <p role="alert">预览失败。{fresh.error}</p>}
      {fresh?.preview && (
        <>
          {fresh.preview.sections.map(({ id, source, text }) => (
            <details key={id} open={source === 'role'}>
              <summary>
                {sources[source]}
                {source === 'capability' ? ' · ' + id : ''}
              </summary>
              <pre className="library-tool-text">{text}</pre>
            </details>
          ))}
          {fresh.preview.environment.length > 0 && (
            <details>
              <summary>环境信息</summary>
              <pre className="library-tool-text">{fresh.preview.environment.join('\n')}</pre>
            </details>
          )}
          {fresh.preview.tools.length > 0 && (
            <p>可见工具 {fresh.preview.tools.map(({ name }) => name).join('、')}</p>
          )}
          {fresh.preview.warnings.map((warning) => (
            <p key={warning} className="proj-hint">
              {warning}
            </p>
          ))}
        </>
      )}
    </details>
  );
}
