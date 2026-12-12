import {useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject} from 'react';
import {api, type DirectoryListing, type Workspace} from './model';
import Icon from '../../shared/components/Icon';
import './workspace-dialog.css';

type Props = {trigger: RefObject<HTMLButtonElement | null>; onCancel: () => void; onBind: (workspace: Workspace) => void};
type Problem = {message: string; retryPath: string};

export default function WorkspaceDialog({trigger, onCancel, onBind}: Props) {
    const dialog = useRef<HTMLDialogElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const alert = useRef<HTMLParagraphElement>(null);
    const pending = useRef<AbortController | null>(null);
    const [listing, setListing] = useState<DirectoryListing>();
    const [filter, setFilter] = useState('');
    const [hidden, setHidden] = useState(false);
    const directories = listing?.directories.filter(({name}) => (hidden || !name.startsWith('.')) &&
        name.toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
    const [operation, setOperation] = useState<'read' | 'bind' | null>(null);
    const [problem, setProblem] = useState<Problem>();

    const run = useCallback(async (kind: 'read' | 'bind', path: string, action: (signal: AbortSignal) => Promise<void>) => {
        if (pending.current) return;
        const request = new AbortController();
        pending.current = request;
        setOperation(kind);
        setProblem(undefined);
        try {
            await action(request.signal);
        } catch (error) {
            if (!request.signal.aborted) setProblem({message: error instanceof Error ? error.message : '操作失败，请重试。', retryPath: path});
        } finally {
            if (pending.current === request) {
                pending.current = null;
                setOperation(null);
            }
        }
    }, []);

    const browse = useCallback((path: string) => void run('read', path, async signal => {
        const result = await api.workspaceDirectories(path, signal);
        if (!signal.aborted) {setListing(result); setFilter('');}
    }), [run]);

    useLayoutEffect(() => {
        const modal = dialog.current!;
        const opener = trigger.current;
        modal.showModal();
        heading.current?.focus();
        browse('');
        return () => {
            pending.current?.abort();
            pending.current = null;
            modal.close();
            opener?.focus();
        };
    }, [browse, trigger]);

    useLayoutEffect(() => {
        if (listing) heading.current?.focus();
    }, [listing]);
    useLayoutEffect(() => { if (problem) alert.current?.focus(); }, [problem]);

    function bind() {
        if (!listing) return;
        void run('bind', listing.path, async signal => {
            const result = await api.bindWorkspace(listing.path, signal);
            if (!signal.aborted) onBind(result);
        });
    }

    function navigateRows(event: KeyboardEvent<HTMLUListElement>) {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const rows = [...event.currentTarget.querySelectorAll('button')];
        const index = rows.indexOf(event.target as HTMLButtonElement);
        if (index < 0) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1);
        rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
    }

    return <dialog ref={dialog} className="wb-directory-dialog" aria-labelledby="wb-directory-title" aria-describedby="wb-directory-description"
        onCancel={event => {event.preventDefault(); onCancel();}}>
        <div className="wb-directory-layout">
            <header>
                <h2 id="wb-directory-title">选择工作区文件夹</h2>
                <p id="wb-directory-description">浏览工作台服务所在设备的文件夹，进入项目目录后确认选择。</p>
            </header>
            <div className="wb-directory-location">
                <button type="button" disabled={listing?.parentPath == null} aria-disabled={!!operation || undefined}
                    onClick={() => {if (listing?.parentPath != null) browse(listing.parentPath);}}><Icon name="arrow-up" size={14}/>上一级</button>
                <h3 ref={heading} tabIndex={-1}><span>主目录</span>{listing?.path && <code> / {listing.path}</code>}</h3>
            </div>
            <div className="directory-tools">
                <input type="search" aria-label="搜索当前目录" placeholder="搜索当前目录" value={filter} onChange={e => setFilter(e.target.value)}/>
                <label><input type="checkbox" checked={hidden} onChange={e => setHidden(e.target.checked)}/> 显示隐藏目录</label>
            </div>
            <div className="wb-directory-content" key={listing?.path}>
                <p className="wb-directory-status" role="status">{operation === 'read' ? '正在读取目录…' : operation === 'bind' ? '正在绑定工作区…' : ''}</p>
                {problem && <div className="wb-directory-error">
                    <p ref={alert} tabIndex={-1} role="alert">{problem.message}</p>
                    <button type="button" onClick={() => {heading.current?.focus(); browse(problem.retryPath);}}>重新读取</button>
                </div>}
                {listing && (directories.length ? <ul aria-label="子目录" className="wb-directory-list" onKeyDown={navigateRows}>
                    {directories.map(({name, path}) => <li key={path}>
                        <button type="button" aria-disabled={!!operation || undefined} onClick={() => browse(path)}><Icon name="folder-fill" size={17}/><span>{name}</span><Icon name="chevron-right" size={13}/></button>
                    </li>)}
                </ul> : <p className="wb-directory-empty">{listing.directories.length ? '没有匹配的文件夹，请调整搜索或显示隐藏目录。' : '没有子目录，仍可选择当前目录。'}</p>)}
            </div>
            <footer>
                <button type="button" onClick={onCancel}>取消</button>
                <button type="button" className="wb-primary" disabled={!listing} aria-disabled={!!operation || undefined} onClick={bind}>选择当前目录</button>
            </footer>
        </div>
    </dialog>;
}
