import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {validAnswer, type AnswerDraft, type ChoiceAnswer} from '../../../shared/conversation';
import Icon from '../../shared/components/Icon';
import MarkdownText from '../../shared/components/MarkdownText';
import {
    active, api, nodeNames, phases, specPath, statuses,
    type Agent, type Question, type Run, type Snapshot, type SpecRef,
} from './model';

const kindLabel: Record<string, string> = {
    agenda: '介绍议题',
    selection: '点名',
    speech: '发言',
    summary: '议题小结',
    disagreement: '未决分歧',
    ruling: '裁决小结',
    verdict: '审查结果',
};

const hostIds = new Set(['host', 'review_host']);

function speakerName(id: string | undefined, agents: Agent[] | undefined) {
    if (!id) return '工作组';
    if (hostIds.has(id)) return '主持人';
    return agents?.find(agent => agent.id === id)?.role ?? nodeNames[id] ?? id;
}

function initials(name: string) {
    return Array.from(name)[0] ?? '·';
}

function hue(name: string) {
    return [...name].reduce((total, char) => total + (char.codePointAt(0) ?? 0), 0) % 4;
}

type Room = 'design' | 'review';
type Message = {room?: Room; topic?: string; round?: number; topics?: string[]; key: string; pass: number; role: string; kind: string; text: string; host: boolean; mine?: boolean};

export default function RequirementsStage({hidden, snapshot, loading, error, busy, onAnswer, onSaveDraft, onDecision, onCancel, onResume, onRetry, onCopy, onHandoff, onOpenExecution, onEdit, onStart}: {
    hidden?: boolean;
    snapshot?: Snapshot;
    loading: boolean;
    error: string;
    busy: boolean;
    onAnswer: (q: Question, value: string | ChoiceAnswer[]) => void;
    onSaveDraft: (q: Question, draft: AnswerDraft) => Promise<boolean>;
    onDecision: (q: Question, allow: boolean) => void;
    onCancel: () => void;
    onResume: () => void;
    onRetry: () => void;
    onCopy: (text: string) => void;
    onHandoff: () => void;
    onOpenExecution: () => void;
    onEdit: () => void;
    onStart: () => void;
}) {
    const run = snapshot?.run;
    const stopped = run?.status === 'failed' || run?.status === 'interrupted';
    const messages = useMemo<Message[]>(() => {
        const run = snapshot?.run;
        const agents = snapshot?.graph.agents;
        const list: (Omit<Message, 'pass'> & {order?: number; pass?: number})[] = (run?.conversation?.discussion ?? []).map(entry => {
            const host = hostIds.has(entry.speakerId);
            const text = entry.text
                ?? (entry.kind === 'selection'
                    ? `请 ${(entry.speakerIds ?? []).map(id => speakerName(id, agents)).join('、')} 发言`
                    : entry.kind === 'agenda' && entry.topics?.length
                        ? `本轮议题：${entry.topics.join('、')}`
                        : entry.topics?.join('\n') ?? '');
            return {
                room: entry.stage, topic: entry.topic, round: entry.round, topics: entry.topics,
                key: entry.id, order: entry.order ?? 0, pass: entry.pass, role: speakerName(entry.speakerId, agents),
                kind: kindLabel[entry.kind] ?? entry.kind, text, host,
            };
        });
        for (const question of run?.conversation?.questions ?? []) {
            if (question.answer === undefined) continue;
            list.push({key: `${question.id}/ask`, order: question.order, role: speakerName(question.agentId, agents), kind: '向你提问', text: question.question, host: false});
            list.push({key: `${question.id}/answer`, order: question.answerOrder ?? question.order, role: '你', kind: '已答复', text: question.answer, host: false, mine: true});
        }
        list.sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER));
        let pass = 1;
        let room: Room = 'design';
        return list.map(message => {
            pass = message.pass ?? pass;
            room = message.room ?? room;
            return {...message, pass, room};
        });
    }, [snapshot]);
    const [selectedRoom, setRoom] = useState<Room>();
    const hasReview = messages.some(message => message.room === 'review');
    const room = selectedRoom ?? (run?.phase === 'reviewing' || (run?.phase === 'published' && hasReview)
        ? 'review' : messages.at(-1)?.room ?? 'design');
    const stream = useRef<HTMLDivElement>(null);
    const entries = messages.filter(message => message.room === room);
    const currentPass = entries.at(-1)?.pass ?? 1;
    const historyMessages = entries.filter(message => message.pass < currentPass);
    const currentMessages = entries.filter(message => message.pass === currentPass);
    const highlights = currentMessages.filter(message => room === 'review' ? message.kind === kindLabel.verdict
        : message.kind === kindLabel.summary || message.kind === kindLabel.ruling);
    const people = [...new Set(currentMessages.filter(message => !message.mine).map(message => message.role))];
    const pending = snapshot?.questions.find(question => question.kind === 'business');
    const approvals = (snapshot?.questions ?? []).filter(question => question.kind === 'tool_approval');
    const visibleRequests = Number(Boolean(pending)) + approvals.length;
    const spec = run && run.phase === 'published' ? run.specRef : undefined;
    const footnote = stopped ? '讨论已停止，请查看上方错误信息。'
        : !run ? '等待讨论开始。'
        : run.status === 'waiting' ? '讨论停在需要你决定的这一步。'
        : run.status === 'completed' ? '讨论已结束。'
        : run.status === 'cancelled' ? '讨论已终止。' : '讨论由主持人推进，需要你时才会打断。';

    return <section className="req" hidden={hidden} aria-label="需求与讨论">
        <div className="req-stream" ref={stream}>
            <div className="disc-stage-bar">
                <div className="disc-stage-switch" role="group" aria-label="讨论阶段">
                    {(['design', 'review'] as const).map(key => <button type="button" key={key} aria-pressed={room === key}
                        className={`disc-stage-tab${room === key ? ' is-active' : ''}`}
                        onClick={() => {setRoom(key); if (stream.current) stream.current.scrollTop = 0;}}>
                        {key === 'design' ? '设计讨论' : '规格审查'}
                        {key === 'review' && spec && room === 'design' && <small>V{spec.version}</small>}
                    </button>)}
                </div>
                {visibleRequests > 0 && <span className="req-wait">{visibleRequests} 项等你处理</span>}
            </div>
            {run && <div className="discussion-info">
                <strong>{phases[run.phase] ?? run.phase}</strong><span>第 {run.round} 轮</span><span>{statuses[run.status]}</span>
                {!!people.length && <div className="roster">参与者 {people.map(name => <span key={name}>{name}</span>)}</div>}
            </div>}
            {spec && run && (room === 'review' || !hasReview) && <DiscussionPanel key={specPath(spec)} title={`设计规格 V${spec.version}`}>
                {open => <SpecCard open={open} spec={spec} run={run} busy={busy} onCopy={onCopy} onHandoff={onHandoff}
                    onOpenExecution={onOpenExecution} onEdit={onEdit}/>}
            </DiscussionPanel>}
            {stopped && run && <section className="req-error req-run-error" role="alert">
                <strong>{run.status === 'failed' ? '讨论失败' : '讨论已中断'}</strong>
                <p>{run.error || '未提供详细原因，请查看后端日志。'}</p>
                <p>运行编号：<code>{run.runId}</code></p>
                <p>{run.canResume ? '处理原因后，可点击下方“继续讨论”。' : '请根据错误检查服务配置或后端日志，处理后新建任务。'}</p>
            </section>}
            {error && <p className="req-error" role="alert">读取失败：{error}
                <button type="button" onClick={onRetry}>重新读取</button></p>}

            {!run && !error && <div className="req-empty">
                <Icon name="stars" size={18}/>
                <div>
                    <h3>{loading ? '正在读取讨论…' : '这个任务还没有讨论'}</h3>
                    <p>写下目标后，主持人会先澄清需求，再依次请参与角色发言。</p>
                    <button type="button" className="tasks-ghost" onClick={onStart}>回到任务列表</button>
                </div>
            </div>}

            {room === 'design' && run?.conversation?.request && <article className="req-msg req-msg-mine">
                <span className="req-avatar" data-hue={hue('你')}>{initials('你')}</span>
                <div><p className="req-meta"><strong>你</strong><span>目标</span></p>
                    <p className="req-bubble">{run.conversation.request}</p></div>
            </article>}

            {historyMessages.length > 0 && <details className="req-history">
                <summary>查看之前的{room === 'review' ? '审查' : '讨论'}（{historyMessages.length} 条）</summary>
                <div className="req-history-body">{historyMessages.map(message => renderMessage(message))}</div>
            </details>}

            {spec && highlights.length > 0 ? <>
                {highlights.map(renderMessage)}
                <details key={room} className="req-history"><summary>查看本轮{room === 'review' ? '审查' : '讨论'}过程</summary>
                    {currentMessages.filter(message => !highlights.includes(message)).map(renderMessage)}
                </details>
            </> : currentMessages.map(message => renderMessage(message))}

            {room === 'review' && !entries.length && !spec && <p className="req-empty">还没有规格审查记录。</p>}
            {room === 'review' && run?.conversation?.draft && <details className="req-history">
                <summary>规格草稿</summary><div className="req-history-body"><MarkdownText text={run.conversation.draft}/></div>
            </details>}
            {approvals.map(question => <ApprovalCard key={question.id} q={question} busy={busy} onDecision={onDecision}/>)}


            {run?.status === 'running' && <p className="req-typing">主持人正在继续讨论…</p>}
        </div>

        {pending && <DiscussionPanel key={pending.id} title="需要你决定" autoOpen>
            <AskCard q={pending} busy={busy} onAnswer={onAnswer} onSaveDraft={onSaveDraft}/>
        </DiscussionPanel>}
        <footer className="req-foot">
            <span className="req-foot-note">{footnote}</span>
            <span className="req-actions">
                {run?.handoff?.status === 'started' && <button className="tasks-ghost" onClick={onOpenExecution}>打开执行画布 <Icon name="arrow-right" size={14}/></button>}
                {run && active(run) && <button type="button" className="tasks-ghost" disabled={busy} onClick={onCancel}>终止讨论</button>}
                {run?.canResume && <button type="button" className="tasks-primary" disabled={busy} onClick={onResume}>继续讨论</button>}
            </span>
        </footer>
    </section>;
}

function DiscussionPanel({title, autoOpen = false, children}: {title: string; autoOpen?: boolean; children: ReactNode | ((open: boolean) => ReactNode)}) {
    const [open, setOpen] = useState(autoOpen);
    const trigger = useRef<HTMLButtonElement>(null);
    const close = useRef<HTMLButtonElement>(null);
    function collapse() {
        setOpen(false);
        window.requestAnimationFrame(() => trigger.current?.focus());
    }
    return <>
        <button ref={trigger} type="button" className={autoOpen ? 'decision-dock' : 'spec-entry'} aria-expanded={open}
            onClick={() => {
                if (open) collapse();
                else {setOpen(true); window.requestAnimationFrame(() => close.current?.focus());}
            }}>
            <span>{title}</span>{open ? '收起' : autoOpen ? '展开裁决' : '查看规格'}
        </button>
        <section hidden={!open} role="dialog" aria-label={title} className={`float-panel${autoOpen ? '' : ' spec-panel'}`}
            onKeyDown={event => {if (event.key === 'Escape') collapse();}}>
            <header className="float-panel-head"><span className="panel-kicker"><Icon name="circle-fill" size={7}/>{autoOpen ? '裁决' : '已发布规格'}</span>
                <button type="button" className="icon-btn panel-close" ref={close} aria-label={`收起${title}`} onClick={collapse}><Icon name="x-lg" size={15}/></button>
            </header>
            {typeof children === 'function' ? children(open) : children}
        </section>
    </>;
}

function renderMessage(message: Message) {
    const selection = message.kind === kindLabel.selection;
    if (message.topics?.length || selection) return <section key={message.key} className="protocol">
        <strong>{selection ? `${message.topic ?? '点名'}${message.round ? ` · 第 ${message.round} 轮` : ''}` : '本轮议程'}</strong>
        {message.topics?.length ? <ol>{message.topics.map((topic, index) => <li key={index}>{topic}</li>)}</ol> : <p>{message.text}</p>}
    </section>;

    return <article data-kind={message.kind} key={message.key} className={`req-msg${message.mine ? ' req-msg-mine' : ''}${message.host ? ' req-msg-host' : ''}`}>
        <span className="req-avatar" data-hue={hue(message.role)}>{initials(message.role)}</span>
        <div><p className="req-meta"><strong>{message.role}</strong><span>{message.kind}{message.kind === kindLabel.summary && message.topic ? ` · ${message.topic}` : ''}</span></p>
            <div className="req-bubble"><MarkdownText text={message.text}/></div></div>
    </article>;
}

export function AskCard({q, busy, onAnswer, onSaveDraft, showBatchTitle = false}: {
    q: Question;
    busy: boolean;
    onAnswer: (q: Question, value: string | ChoiceAnswer[]) => void;
    onSaveDraft: (q: Question, draft: AnswerDraft) => Promise<boolean>;
    showBatchTitle?: boolean;
}) {
    const items = q.items ?? [];
    const [index, setIndex] = useState(q.draft?.index ?? 0);
    const [answers, setAnswers] = useState<(ChoiceAnswer | null)[]>(() => q.draft?.answers ?? items.map(() => null));
    const [text, setText] = useState('');
    const item = items[index];
    const answer = answers[index];
    const last = index >= items.length - 1;
    const ready = item ? validAnswer(item, answer) : Boolean(text.trim());
    const customLabel = q.purpose === 'analysis-revision' ? '补充要求并继续修订' : '自定义回答';
    const revisionIssues = q.purpose === 'analysis-revision' ? q.question.split('\n').slice(1).join('\n') : '';

    function updateAnswer(value: ChoiceAnswer) {
        setAnswers(previous => previous.map((answer, i) => i === index ? value : answer));
    }

    async function moveTo(next: number) {
        if (await onSaveDraft(q, {index: next, answers})) setIndex(next);
    }

    return <section className="req-card" aria-label="需要你决定">
        <p className="req-card-kicker">需要你决定{items.length > 1 && ` · 第 ${index + 1} / ${items.length} 题`}</p>
        {showBatchTitle && item && q.question !== item.question && <p className="req-question-context">{q.question}</p>}
        <h3 aria-live="polite">{item?.question ?? q.question}</h3>
        {revisionIssues && <p className="req-question-context">{revisionIssues}</p>}
        {item && <div className="req-options" role="group" aria-label="回答选项">
            {item.options.map((option, optionIndex) => <button key={option} type="button" disabled={busy}
                aria-pressed={!!answer && 'option' in answer && answer.option === optionIndex}
                onClick={() => updateAnswer({option: optionIndex})}>
                {option}
            </button>)}
        </div>}
        <label className="req-custom-answer">
            {customLabel}
            <textarea rows={2} disabled={busy} value={item ? (answer && 'custom' in answer ? answer.custom : '') : text}
                      onChange={event => item ? updateAnswer({custom: event.target.value}) : setText(event.target.value)}/>
        </label>
        <div className="req-card-actions">
            {index > 0 && <button type="button" className="tasks-ghost" disabled={busy}
                onClick={() => void moveTo(index - 1)}>上一题</button>}
            <button type="button" className="tasks-primary" disabled={busy || !ready}
                    onClick={() => {
                        if (!last) void moveTo(index + 1);
                        else if (!item) onAnswer(q, text.trim());
                        else if (items.every((question, i) => validAnswer(question, answers[i]))) {
                            onAnswer(q, answers as ChoiceAnswer[]);
                        }
                    }}>
                {last ? '提交决定' : '下一题'}
            </button>
        </div>
    </section>;
}

export function ApprovalCard({q, busy, onDecision}: {q: Question; busy: boolean; onDecision: (q: Question, allow: boolean) => void}) {
    const fields: [string, string | undefined][] = [
        ['命令', q.command], ['执行目录', q.cwd], ['来源 URL', q.url], ['目标路径', q.path], ['申请理由', q.reason],
    ];
    return <section className="req-card req-card-approval" aria-label="单次授权">
        <p className="req-card-kicker">需要你批准 · 单次授权</p>
        <h3>{q.question}</h3>
        <dl>{fields.filter(([, value]) => value).map(([label, value]) => <div key={label}>
            <dt>{label}</dt><dd><code>{value}</code></dd></div>)}</dl>
        <div className="req-card-actions">
            <button type="button" className="tasks-ghost" disabled={busy} onClick={() => onDecision(q, false)}>拒绝本次</button>
            <button type="button" className="tasks-primary" disabled={busy} onClick={() => onDecision(q, true)}>批准本次</button>
        </div>
    </section>;
}

function PublishedText({id}: {id: string}) {
    const [markdown, setMarkdown] = useState<string>();
    const [error, setError] = useState('');
    const [retry, setRetry] = useState(0);
    const [source, setSource] = useState(false);
    useEffect(() => {
        const controller = new AbortController();
        setError('');
        api.publishedSpec(id, controller.signal).then(result => {
            if (!controller.signal.aborted) setMarkdown(result.markdown);
        }).catch(reason => {
            if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法读取规格');
        });
        return () => controller.abort();
    }, [id, retry]);
    if (error) return <p role="alert">规格读取失败：{error} <button className="tasks-ghost" onClick={() => setRetry(n => n + 1)}>重试</button></p>;
    if (markdown === undefined) return <p role="status">正在读取设计规格…</p>;
    return <div className="spec-reader">
        <button className="tasks-ghost" onClick={() => setSource(!source)}>{source ? '返回预览' : '查看 Markdown 源文'}</button>
        {source ? <pre>{markdown}</pre> : <MarkdownText text={markdown}/>}
    </div>;
}

function SpecCard({open, spec, run, busy, onCopy, onHandoff, onOpenExecution, onEdit}: {
    open: boolean;
    spec: SpecRef;
    run: Run;
    busy: boolean;
    onCopy: (text: string) => void;
    onHandoff: () => void;
    onOpenExecution: () => void;
    onEdit: () => void;
}) {
    const path = specPath(spec);
    const handoff = run.handoff;
    return <section className="req-spec" aria-label="设计规格">
        <header>
            <h3>设计规格 V{spec.version}</h3>
            <span className="req-spec-pill">已发布</span>
        </header>
        {open && <PublishedText id={run.runId}/>}
        <code>{path}</code>
        {handoff?.status === 'failed' && <p className="req-error" role="alert">交接失败：{handoff.error}</p>}
        {handoff?.status === 'started' && <p className="req-spec-done">此版本已用于执行。</p>}
        <div className="req-spec-actions">
            <button type="button" className="tasks-ghost" onClick={() => onCopy(path)}>复制路径</button>
            {handoff?.status === 'started'
                ? <button type="button" className="tasks-primary" onClick={onOpenExecution}>打开执行</button>
                : <><button type="button" className="tasks-ghost" disabled={busy} onClick={onEdit}>编辑执行图</button>
                    <button type="button" className="tasks-primary" disabled={busy} onClick={onHandoff}>确认并进入执行</button></>}
        </div>
    </section>;
}
