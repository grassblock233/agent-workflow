import { memo, useRef, type ReactNode } from 'react';
import CopyButton from './CopyButton';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { desktopBridge } from '../desktop/bridge';

const plugins = [remarkGfm];
function CopyBlock({ children, label }: { children: ReactNode; label: string }) {
  const body = useRef<HTMLDivElement>(null);
  return (
    <div className="copy-block">
      <div ref={body}>{children}</div>
      <CopyButton label={label} value={() => body.current?.innerText ?? ''} />
    </div>
  );
}
const components: Components = {
  pre: ({ children }) => (
    <CopyBlock label="复制代码">
      <pre tabIndex={0}>{children}</pre>
    </CopyBlock>
  ),
  table: ({ children }) => (
    <CopyBlock label="复制表格">
      <div className="markdown-table" role="region" aria-label="表格（可横向滚动）" tabIndex={0}>
        <table>{children}</table>
      </div>
    </CopyBlock>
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

export default memo(function MarkdownText({ text }: { text: string }) {
  return (
    <div className="markdown-text">
      <Markdown remarkPlugins={plugins} components={components} skipHtml>
        {text}
      </Markdown>
    </div>
  );
});
