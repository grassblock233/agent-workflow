import { memo } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { desktopBridge } from '../desktop/bridge';

const plugins = [remarkGfm];
const components: Components = {
  pre: ({ children }) => <pre tabIndex={0}>{children}</pre>,
  table: ({ children }) => (
    <div className="markdown-table" role="region" aria-label="表格（可横向滚动）" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  a: ({ href, children }) =>
    href ? (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => {
          // 桌面版由主进程校验 HTTP(S) 后交给系统浏览器，不携带应用会话。
          if (desktopBridge() && /^https?:\/\//i.test(href)) {
            event.preventDefault();
            void desktopBridge()?.openExternal(href);
          }
        }}
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  // Model-authored image URLs should not fetch remote content automatically.
  img: ({ alt }) => <span>{alt || '图片'}</span>,
};

export type MarkdownCache = Map<string, React.ReactElement>;

export default memo(function MarkdownText({ text, cache }: { text: string; cache?: MarkdownCache }) {
  if (!cache) return (
    <div className="markdown-text">
      <Markdown remarkPlugins={plugins} components={components} skipHtml>{text}</Markdown>
    </div>
  );
  // Cache the synchronous renderer's output, not an unevaluated JSX tag.
  let content = cache.get(text);
  if (!content) {
    content = Markdown({ remarkPlugins: plugins, components, skipHtml: true, children: text });
    if (cache.size >= 48) cache.delete(cache.keys().next().value!);
    cache.set(text, content);
  }
  return <div className="markdown-text">{content}</div>;
});
