import { useErrorToast } from '../primitives/SuccessToasts';
import Icon from '../primitives/Icon';
import CopyButton from '../primitives/CopyButton';
import { useEffect, useMemo, useState } from 'react';
import type { DeliveryFile, DeliveryRepository } from '@weave/contracts';
import { prefix, request } from '../api/index';

const blocked: Record<string, string> = {
  WORKSPACE_READ_ONLY: '工作区仅允许读取。',
  BRANCH_REQUIRED: '请先在工作区切换到本地分支。',
  DELIVERY_BRANCH_CHECKED_OUT: '当前在交付分支，请切换到目标分支。',
  DELIVERY_BRANCH_MOVED: '交付分支已偏离受审提交。',
  GIT_OPERATION_IN_PROGRESS: '请先完成工作区中的 Git 操作。',
  DIRTY_WORKTREE: '工作区有未提交改动或未跟踪文件，请检查并处理后刷新（包括 .weave/ 下的文件）。',
  UNSUPPORTED_GIT_INDEX: '索引隐藏了部分文件的变化，无法确认工作区干净。',
  SHALLOW_REPOSITORY: '浅克隆缺少完整历史，无法安全快进。',
  FAST_FORWARD_REQUIRED: '分支历史已分叉，无法快进。',
  ALREADY_APPLIED: '当前分支已包含受审提交。',
};
const labels: Record<string, string> = { A: '新增', D: '删除', M: '修改', T: '类型变化' };
type Leaf = { path: string; file?: DeliveryFile; change?: string };
type Folder = { folders: Map<string, Folder>; items: Leaf[] };
function tree(items: Leaf[]) {
  const root: Folder = { folders: new Map(), items: [] };
  for (const item of items) {
    let parent = root;
    for (const dir of item.path.split('/').slice(0, -1)) {
      if (!parent.folders.has(dir)) parent.folders.set(dir, { folders: new Map(), items: [] });
      parent = parent.folders.get(dir)!;
    }
    parent.items.push(item);
  }
  return root;
}

type Selection = { path: string; mode: 'content' | 'diff' | 'preview' };
function FileTree({
  folder,
  selected,
  pick,
}: {
  folder: Folder;
  selected: string;
  pick: (file: Leaf) => void;
}) {
  return (
    <>
      {Array.from(folder.folders, ([name, sub]) => (
        <details key={name} open>
          <summary>
            <Icon name="folder2" size={14} /> {name}
          </summary>
          <FileTree folder={sub} selected={selected} pick={pick} />
        </details>
      ))}
      {folder.items.map((item) => (
        <button
          key={item.path}
          type="button"
          title={item.path}
          onClick={() => pick(item)}
          aria-pressed={item.path === selected}
          className="file-row"
        >
          <Icon name="file-earmark-text" size={14} />
          <span>{item.path.split('/').at(-1)}</span>
          {item.change && <small>{labels[item.change] ?? item.change}</small>}
        </button>
      ))}
    </>
  );
}

function FileBody({
  url,
  sha,
  selection,
  deliveryId,
}: {
  url: string;
  sha: string;
  selection: Selection;
  deliveryId?: string;
}) {
  const { path, mode } = selection;
  const query =
    '?path=' + encodeURIComponent(path) + (deliveryId ? '&deliveryId=' + encodeURIComponent(deliveryId) : '');
  const [result, setResult] = useState<{ text?: string | null; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void request<{ sha: string; text: string | null; patch: string }>(
      url + (mode === 'diff' ? '/diff' : '/file') + query,
      undefined,
      'GET',
      controller.signal,
    )
      .then((r) => {
        if (r.sha !== sha) throw Error('受审版本已改变，请刷新。');
        if (!controller.signal.aborted) setResult({ text: mode === 'diff' ? r.patch : r.text });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setResult({ error: err.message });
      });
    return () => controller.abort();
  }, [url, query, mode, sha]);
  if (!result) return <p role="status">正在读取文件…</p>;
  if (result.error) return <p role="alert">{result.error}</p>;
  if (result.text === null) return <p>二进制或非 UTF-8 文件，请下载后查看。</p>;
  if (mode === 'preview')
    return (
      <iframe
        title={'隔离预览 · ' + path}
        sandbox=""
        referrerPolicy="no-referrer"
        src={prefix + url + '/preview' + query}
      />
    );
  if (!result.text) return <p>{mode === 'diff' ? '相对基线没有变化。' : '文件为空。'}</p>;
  return (
    <pre tabIndex={0}>
      {mode === 'diff' && result.text.length < 200000
        ? result.text.split('\n').map((line, i) => (
            <span
              className={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : undefined}
              key={i}
            >
              {line}
              {'\n'}
            </span>
          ))
        : result.text}
    </pre>
  );
}

function Browser({ repo, files, url }: { repo: DeliveryRepository; files: DeliveryFile[]; url: string }) {
  const saved = history.state?.delivery;
  const [changedOnly, filter] = useState(saved?.sha === repo.sha && !!saved.changedOnly);
  const [picked, pick] = useState<Selection | undefined>(saved?.sha === repo.sha ? saved.picked : undefined);
  useEffect(() => {
    history.replaceState({ ...history.state, delivery: { sha: repo.sha, picked, changedOnly } }, '');
  }, [picked, changedOnly, repo.sha]);
  const { items, root } = useMemo(() => {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const changed = new Map(repo.changes.map((change) => [change.path, change.status]));
    const paths = changedOnly
      ? [...changed.keys()]
      : [...new Set([...byPath.keys(), ...changed.keys()])].sort();
    const items: Leaf[] = paths.map((path) => ({
      path,
      file: byPath.get(path),
      change: changed.get(path),
    }));
    return { items, root: tree(items) };
  }, [files, repo.changes, changedOnly]);
  const initial = (item: Leaf): Selection => ({
    path: item.path,
    mode: item.file?.kind === 'file' ? 'content' : 'diff',
  });
  const selected =
    items.find((item) => item.path === picked?.path) ?? items.find((item) => item.change) ?? items[0];
  if (!selected) return <p>受审提交中没有文件。</p>;
  const selection = picked?.path === selected.path ? picked : initial(selected);
  const regular = selected.file?.kind === 'file';
  const mode = (mode: Selection['mode']) => () => pick({ path: selected.path, mode });
  return (
    <div className="review-browser">
      <div className="review-tree">
        <label className="choice">
          <input
            type="checkbox"
            checked={changedOnly}
            disabled={!repo.changes.length}
            onChange={(e) => filter(e.target.checked)}
          />
          只看变更 ({repo.changes.length})
        </label>
        <FileTree folder={root} selected={selected.path} pick={(item) => pick(initial(item))} />
      </div>
      <div className="review-file">
        <strong>{selected.path}</strong>
        <div className="row">
          {regular && (
            <button aria-pressed={selection.mode === 'content'} onClick={mode('content')}>
              内容
            </button>
          )}
          <button aria-pressed={selection.mode === 'diff'} onClick={mode('diff')}>
            差异
          </button>
          {regular && /\.html?$/i.test(selected.path) && (
            <button aria-pressed={selection.mode === 'preview'} onClick={mode('preview')}>
              隔离预览
            </button>
          )}
          {regular && (
            <a
              download
              className="button"
              href={
                prefix +
                url +
                '/download?path=' +
                encodeURIComponent(selected.path) +
                (repo.deliveryId ? '&deliveryId=' + encodeURIComponent(repo.deliveryId) : '')
              }
            >
              下载文件
            </a>
          )}
        </div>
        <FileBody
          url={url}
          selection={selection}
          sha={repo.sha}
          deliveryId={repo.deliveryId}
          key={selection.mode + '/' + selected.path}
        />
      </div>
    </div>
  );
}

export function ReviewedFiles({
  id,
  deliveryId,
  sha,
  online,
  revision,
}: {
  id: string;
  deliveryId?: string;
  sha: string;
  online: boolean;
  revision: number;
}) {
  const url = 'runs/' + id + '/delivery';
  const query = deliveryId ? '?deliveryId=' + encodeURIComponent(deliveryId) : '';
  const [data, setData] = useState<{ repo: DeliveryRepository; files: DeliveryFile[] }>();
  const report = useErrorToast();
  const [readError, readFailed] = useState('');
  const [applying, apply] = useState(false);
  const [loading, wait] = useState(true);
  const [counter, update] = useState(0);
  const reload = () => update((n) => n + 1);
  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    const read = <T,>(path: string) => request<T>(url + path + query, undefined, 'GET', controller.signal);
    wait(true);
    void Promise.all([read<DeliveryRepository>(''), read<{ sha: string; files: DeliveryFile[] }>('/files')])
      .then(([repo, listing]) => {
        if (controller.signal.aborted) return;
        if (repo.deliveryId !== deliveryId || repo.sha !== sha || listing.sha !== sha)
          throw Error('受审版本已改变，请刷新页面。');
        readFailed('');
        setData({ repo, files: listing.files });
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          readFailed(e.message);
          setData(undefined);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) wait(false);
      });
    return () => controller.abort();
  }, [url, sha, counter, online, revision, deliveryId, query]);

  async function merge(repo: DeliveryRepository) {
    if (repo.applyError || !repo.currentHead || !repo.currentBranch || applying || loading || !online) return;
    if (
      !confirm(
        [
          '确认将当前分支快进至受审提交？',
          repo.root,
          repo.currentBranch,
          repo.currentHead + ' → ' + sha,
          '此操作会更新本机文件，不会推送到远端。',
        ].join('\n'),
      )
    )
      return;
    apply(true);
    try {
      await request(url + '/apply', {
        expectedBranch: repo.currentBranch,
        expectedHead: repo.currentHead,
        expectedVersion: repo.version,
        reviewedSha: sha,
        deliveryId,
        confirmed: true,
      });
    } catch (e) {
      report((e as Error).message);
    } finally {
      apply(false);
      reload();
    }
  }
  const repo = data?.repo;
  return (
    <section className="stack review-files" aria-label="受审文件">
      <div className="row">
        <h2>交付文件</h2>
        {data && (
          <small>
            {data.files.length} 个文件 · {data.repo.changes.length} 项变更
          </small>
        )}
        <button
          disabled={!online || loading || applying}
          onClick={() => {
            reload();
          }}
        >
          刷新
        </button>
        {data && (
          <a className="button" href={prefix + url + '/download' + query} download>
            下载 ZIP
          </a>
        )}
      </div>
      {loading && !data && <p role="status">{online ? '正在读取受审提交…' : '等待重新连接…'}</p>}
      {readError && <p role="alert">{readError}</p>}
      {data && repo && (
        <>
          <Browser repo={repo} files={data.files} url={url} />
          <div className="row">
            <strong>{repo.merged ? '当前分支已包含成果' : '尚未合并'}</strong>
            <code title={repo.currentHead ?? ''}>
              {repo.currentBranch?.replace(/^refs\/heads\//, '') ?? '未检出分支'} ·{' '}
              {repo.currentHead?.slice(0, 12)}
            </code>
            {!repo.merged && (
              <button
                className="primary"
                disabled={!online || !!repo.applyError || applying || loading}
                onClick={() => merge(repo)}
              >
                {applying ? '正在应用…' : '应用到当前分支'}
              </button>
            )}
          </div>
          {!repo.merged && repo.applyError && <small>{blocked[repo.applyError] ?? repo.applyError}</small>}
          <details>
            <summary>交付分支 · {repo.deliveryBranch}</summary>
            <p>
              受审提交 <code>{sha}</code>
            </p>
            <p>
              基线提交 <code>{repo.base}</code>
            </p>
            <p>
              当前分支 <code>{repo.currentHead}</code>
            </p>
            <p>
              交付分支 <code>{repo.deliveryHead ?? '已删除'}</code>
            </p>
            <p>
              工作区 <code>{repo.root}</code>
            </p>
            <CopyButton label="复制工作区路径" value={repo.root} />
          </details>
        </>
      )}
    </section>
  );
}
