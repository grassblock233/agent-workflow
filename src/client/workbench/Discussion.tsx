import {Fragment, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode} from 'react';
import Icon from '../components/Icon';
import {active, nodeNames, phases, type Question, type Snapshot} from './model';

export function roleOf(snap: Snapshot | undefined, id: string | undefined) {
    return snap?.graph.agents.find(a => a.id === id)?.role ?? (id && (nodeNames[id] ?? id)) ?? '工作流';
}
export function BusinessReply({q, busy, onAnswer}: {q: Question; busy: boolean; onAnswer: (q: Question, value: string) => void}) {
    const [text, setText] = useState('');
    return <form className="wb-reply" onSubmit={e => {e.preventDefault(); if (text.trim() && !busy) onAnswer(q, text);}}>
        <textarea rows={2} aria-label="业务答复" value={text} onChange={e => setText(e.target.value)} placeholder="只回答这条问题…"/>
        <button className="wb-primary" type="submit" disabled={busy || !text.trim()}>发送答复</button>
    </form>;
}
export function Approval({q, busy, onDecision}: {q: Question; busy: boolean; onDecision: (q: Question, allow: boolean) => void}) {
    const shell = q.requestedScope === 'native_shell' || q.command !== undefined;
    const fields = [['调用 ID', q.callId ?? q.id], ['发起角色 / 任务', q.agentId ?? q.taskId], ['命令', q.command], ['执行目录', q.cwd], ['来源 URL', q.url], ['目标路径', q.path], ['申请理由', q.reason]];
    return <section className="wb-approval" aria-label="逐次工具授权">
        <span className="wb-kicker">TOOL REQUEST / 单次授权</span><h4>{shell ? '原生 Shell' : q.url ? '依赖下载' : '工具申请'}</h4>
        <p>{q.question}</p>
        <dl>{fields.flatMap(([key, value]) => value !== undefined ? [<div key={key}><dt>{key}</dt><dd><pre>{value}</pre></dd></div>] : [])}</dl>
        {shell && <p className="wb-warning">原生 Shell 没有沙箱。命令以服务进程用户运行，可访问工作区外的文件和网络。</p>}
        <div className="wb-actions"><button type="button" disabled={busy} onClick={() => onDecision(q, false)}>拒绝本次</button><button type="button" className="wb-approve" disabled={busy} onClick={() => onDecision(q, true)}>批准本次</button></div>
    </section>;
}
function Stream({label, tail, children}: {label: string; tail?: string; children: ReactNode}) {
    const stream = useRef<HTMLDivElement>(null), stick = useRef(true);
    useLayoutEffect(() => {
        if (stick.current && stream.current) stream.current.scrollTop = stream.current.scrollHeight;
    }, [tail]);
    return <div className="wb-stream" ref={stream} role="region" aria-label={label} tabIndex={0} onScroll={e => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    }}>{children}</div>;
}
function Bubble({speaker, label, text, mine, children}: {speaker: string; label: string; text: string; mine?: boolean; children?: ReactNode}) {
    return <article className={`wb-bubble-row${mine ? ' mine' : ''}`}>
        <span className="wb-avatar" aria-hidden="true" data-color={avatarColor(speaker)}>{Array.from(speaker)[0]}</span>
        <div><div className="wb-bubble-label">{speaker} <small>{label}</small></div><p>{text}</p>{children}</div>
    </article>;
}
const entryLabels = {agenda: '议程', selection: '点名', speech: '发言', summary: '议题总结', disagreement: '未决分歧', ruling: '裁决总结', verdict: '审查结果'};

export default function Discussion({snap, workspace, busy, onStart, onAnswer, onDecision, auto, setAuto, text, setText}: {
    snap?: Snapshot; workspace: boolean; busy: boolean; auto: boolean; setAuto: (auto: boolean) => void;
    text: string; setText: (text: string) => void; onStart: (e: FormEvent) => void;
    onAnswer: (q: Question, value: string) => void; onDecision: (q: Question, allow: boolean) => void;
}) {
    const run = snap?.run;
    const conversation = run?.conversation;
    const entries = conversation?.discussion ?? [];
    const pending = new Map(snap?.questions.filter(q => q.kind === 'business').map(q => [q.id, q]));
    const approvals = snap?.questions.filter(q => q.kind === 'tool_approval') ?? [];
    const history = conversation?.questions ?? [];
    const known = new Set(history.map(q => q.id));
    const questions = [...history, ...[...pending.values()].filter(q => !known.has(q.id)).map(q => ({...q, answer: undefined}))];
    const last = questions.at(-1);
    return <div className="wb-discussion-room" role="group" aria-label="需求讨论室">
        <section className="wb-discussion" aria-labelledby="wb-qa-title">
            <header className="wb-pane-head"><div className="wb-square"><Icon name="menu" size={19}/></div><div><h2 id="wb-qa-title">主持人问答</h2><p>提交需求、回答澄清问题与裁决分歧</p></div>{pending.size > 0 && <span className="wb-chip">{pending.size} 条待答</span>}</header>
            <Stream label="问答记录" tail={`${last?.id ?? ''}:${last?.answer !== undefined}:${pending.size}`}>
                {conversation?.request && <Bubble speaker="你" label="原始需求" text={conversation.request} mine/>}
                {!run && <div className="wb-empty"><div className="wb-empty-symbol"><Icon name="sparkles" size={29}/></div><h3>先把问题说清楚</h3><p>描述目标、约束和验收预期。关键信息不足时，主持人会在这里提问。</p></div>}
                {questions.map(q => {
                    const waiting = pending.get(q.id);
                    return <Fragment key={q.id}>
                        <Bubble speaker={roleOf(snap, q.agentId)} label={waiting ? '待答' : '向你提问'} text={q.question}>
                            {waiting && <BusinessReply q={waiting} busy={busy} onAnswer={onAnswer}/>}
                        </Bubble>
                        {q.answer !== undefined && <Bubble speaker="你" label="已提交答复" text={q.answer} mine/>}
                    </Fragment>;
                })}
            </Stream>
            {!run ? <form className="wb-composer" onSubmit={onStart}>
                <label htmlFor="requirements">需求描述</label><textarea id="requirements" rows={4} placeholder="例如：我需要一个排班工具，支持按周轮换、冲突提示和 CSV 导出。" value={text} onChange={e => setText(e.target.value)} required/>
                <div className="wb-composer-bottom"><label className="wb-checkbox"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)}/> 审查通过后自动交接</label><button className="wb-primary" type="submit" disabled={!workspace || busy || !text.trim()}>启动需求分析 <span aria-hidden="true">↗</span></button></div>
                {!workspace && <small>先通过左侧的「选择文件夹」绑定工作区。</small>}
            </form> : (!pending.size || approvals.length > 0) && <div className="wb-composer wb-question-list" aria-label="问答状态">
                {approvals.map(q => <Approval key={q.id} q={q} busy={busy} onDecision={onDecision}/>)}
                {!pending.size && !approvals.length && <p>{active(run) ? '暂无待答问题。' : '本次运行不再接收回复。'}</p>}
            </div>}
        </section>
        <section className="wb-discussion" aria-labelledby="wb-group-title">
            <header className="wb-pane-head"><div className="wb-square"><Icon name="panel" size={19}/></div><div><h2 id="wb-group-title">多人讨论</h2><p>{run ? phases[run.phase] ?? run.phase : '公开发言 · 只读'}</p></div></header>
            <Stream label="多人讨论记录" tail={entries.at(-1)?.id}>
                {!entries.length && <div className="wb-empty"><h3>暂无公开发言</h3><p>{!run || active(run) ? '主持人开启讨论后，议程、点名、各角色的发言和总结会依次出现在这里。' : '本次运行没有记录公开讨论。'}</p></div>}
                {entries.map(entry => <Fragment key={entry.id}>
                    {entry.kind === 'agenda' && <div className="wb-system"><span>规格迭代 {entry.pass} · {entry.stage === 'design' ? '需求讨论' : '独立审查'}</span></div>}
                    {entry.kind === 'selection' && <div className="wb-system"><span>{entry.topic} · 第 {entry.round} 轮</span></div>}
                    <Bubble speaker={roleOf(snap, entry.speakerId)} label={entryLabels[entry.kind]} text={entry.text ?? (entry.topics?.map((topic, i) => `${i + 1}. ${topic}`).join('\n') ?? entry.speakerIds?.map(id => roleOf(snap, id)).join(' → ') ?? '')}/>
                </Fragment>)}
            </Stream>
        </section>
    </div>;
}
function avatarColor(label: string) { return [...label].reduce((a, c) => (a + c.codePointAt(0)!) % 4, 0); }
