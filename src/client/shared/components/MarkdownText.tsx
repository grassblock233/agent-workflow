import {memo} from 'react';
import Markdown, {type Components} from 'react-markdown';
import remarkGfm from 'remark-gfm';

const plugins = [remarkGfm];
const components: Components = {
    table: ({children}) => <div className="markdown-table" role="region" aria-label="表格（可横向滚动）" tabIndex={0}><table>{children}</table></div>,
    a: ({href, children}) => href
        ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
        : <span>{children}</span>,
    // Model-authored image URLs should not fetch remote content automatically.
    img: ({alt}) => <span>{alt || '图片'}</span>,
};

export default memo(function MarkdownText({text}: {text: string}) {
    return <div className="markdown-text"><Markdown remarkPlugins={plugins} components={components} skipHtml>{text}</Markdown></div>;
});
