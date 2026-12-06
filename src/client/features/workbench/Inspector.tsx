import Icon from '../../shared/components/Icon';
import {delivered, invocationRound, nodeNames, visibleLinks, specPath, type Diagram, type Reviews, type Review, type Snapshot} from './model';
import {Approval, BusinessReply, roleOf} from './Discussion';
import type {CanvasSelection} from './Canvas';
import type {Question} from './model';

export function ReviewEvidence({review}: {review: Review}) {
    return <div className="wb-evidence"><p><span className={`wb-chip ${review.verdict === 'passed' ? 'wb-success' : 'wb-warning'}`}>{review.verdict === 'passed' ? '审查通过' : '审查不通过'}</span></p>
        {review.issues?.map((issue, index) => <p className="wb-warning" key={index}>{issue}</p>)}
        {!!review.suggestions?.length && <details><summary>非阻塞建议</summary><ul>{review.suggestions.map((suggestion, index) => <li key={index}>{suggestion}</li>)}</ul></details>}
        <p><strong>受审提交</strong><br/><code>{review.reviewedCommit}</code></p>
        {review.noTestsReason && <p>{review.noTestsReason}</p>}
        {!!review.items?.length && <details><summary>验收条件与逐项结论</summary><pre>{JSON.stringify(review.items, null, 2)}</pre></details>}
        {!!review.evidence?.length && <details><summary>测试执行证据</summary><pre>{JSON.stringify(review.evidence, null, 2)}</pre></details>}
    </div>;
}
export default function Inspector({snap, selection, draft, paths, checks, reviews, workspacePath, busy, onAnswer, onDecision, onCopy, onRole, onControl, onDelete, onRemoveLink}: {
    snap?: Snapshot; selection?: CanvasSelection; draft?: Diagram; paths?: Record<string, string>; checks?: string[]; reviews: Reviews; workspacePath?: string; busy: boolean;
    onAnswer: (q: Question, value: string) => void; onDecision: (q: Question, allow: boolean) => void;
    onCopy: (text: string) => void; onRole: (id: string, key: 'role' | 'task' | 'prompt', text: string) => void; onControl: (id: string, key: 'label' | 'detail', text: string) => void; onDelete: (id: string) => void; onRemoveLink: (from: string, to: string) => void;
}) {
    const run = snap?.run, graph = draft ?? snap?.graph;
    const [roundText, id] = !draft && selection?.type === 'node' ? selection.id.split(':') : ['', selection?.id];
    const round = Number(roundText);
    const node = id && selection?.type === 'node' ? graph?.nodes.find(n => n.id === id) : undefined;
    const agent = graph?.agents.find(a => a.id === node?.agentId);
    const instances = !draft && run && node ? snap.graph.instances.filter(i => i.agentId === (node.agentId ?? node.id) && invocationRound(run.runId, i.id) === round) : [];
    const route = !draft && selection?.type === 'edge' ? /^(\d+):review>(\d+):/.exec(selection.id) : undefined;
    const feedback = route && reviews[Number(route[1])];
    const edge = selection?.type === 'edge' && draft ? visibleLinks(draft, draft.nodes.filter(n => n.kind === 'executor')).find(e => `${e.from}>${e.to}` === selection.id) : undefined;
    const label = (id: string) => graph?.agents.find(a => a.id === id)?.role ?? nodeNames[id] ?? id;
    const deliver = !!run && delivered(run);
    const questions = draft ? [] : [...(snap?.questions ?? [])].sort((a, b) => Number(b.agentId === node?.id) - Number(a.agentId === node?.id));
    return <aside className="wb-inspector" aria-label="执行详情">
        <header className="wb-pane-head"><div className="wb-square"><Icon name="panel" size={18}/></div><div><h2>{draft ? '模板详情' : '运行详情'}</h2><p>{draft ? '编辑不影响当前运行' : '选择节点或连线查看'}</p></div></header>
        <div className="wb-inspector-scroll">
            {questions.map(q => q.kind === 'tool_approval' ? <Approval key={q.id} q={q} busy={busy} onDecision={onDecision}/> : <section key={q.id} className="wb-section"><span className="wb-kicker">BUSINESS / 待回复</span><h3>{roleOf(snap, q.agentId)}</h3><p>{q.question}</p><BusinessReply q={q} busy={busy} onAnswer={onAnswer}/></section>)}
            {feedback && <section className="wb-section"><span className="wb-kicker">REWORK / 审查反馈</span><h3>审查 #{route![1]}{route![1] !== route![2] ? ` → 修复 #${route![2]}` : ' · 返工路径'}</h3><ReviewEvidence review={feedback}/></section>}
            {edge && <section className="wb-section"><span className="wb-kicker">CONNECTION / 连接</span><h3>{label(edge.from)} → {label(edge.to)}</h3><p>{edge.outcome ? '固定阶段流转，不可删除。' : '后续任务依赖前置结果。'}</p>{!edge.outcome && <button type="button" onClick={() => onRemoveLink(edge.from, edge.to)}>移除连线</button>}</section>}
            {selection?.type === 'edge' && !draft && !feedback && <section className="wb-section"><h3>运行连线</h3><p>{selection.id.replace('>', ' → ')}</p></section>}
            {selection?.type === 'node' && <section className="wb-section"><span className="wb-kicker">NODE / {round ? `第 ${round} 轮` : '节点'}</span><h3>{agent?.role ?? node?.label ?? (node && nodeNames[node.kind]) ?? nodeNames[id ?? ''] ?? id}</h3>
                {draft && agent ? <><label>角色显示名<input disabled={busy} value={agent.role} onChange={e => onRole(agent.id, 'role', e.target.value)}/></label><label>任务说明<textarea rows={4} disabled={busy} value={agent.task} onChange={e => onRole(agent.id, 'task', e.target.value)}/></label><label>角色提示词<textarea rows={3} disabled={busy} value={agent.prompt} onChange={e => onRole(agent.id, 'prompt', e.target.value)}/></label>{node?.kind === 'executor' && <button type="button" disabled={busy} onClick={() => onDelete(agent.id)}>移除执行节点</button>}</> : draft && node && !agent ? <><label>显示名<input disabled={busy} value={node.label ?? nodeNames[node.kind]} onChange={e => onControl(node.id, 'label', e.target.value)}/></label><label>说明<textarea rows={4} disabled={busy} value={node.detail ?? ''} onChange={e => onControl(node.id, 'detail', e.target.value)}/></label></> : <p>{agent?.task ?? node?.detail}</p>}
                {!!instances.length && <details><summary>运行实例（{instances.length}）</summary>{instances.map(i => <p key={i.id}><code>{i.id}</code><br/>{i.task}{i.path && <><br/><code>{i.path}</code><button type="button" onClick={() => onCopy(i.path!)}>复制快照路径</button></>}</p>)}</details>}
                {id === 'review' && reviews[round] && <ReviewEvidence review={reviews[round]}/>}
                {draft && id && (paths?.[id] ? <p><code>{paths[id]}</code><button type="button" onClick={() => onCopy(paths[id])}>复制节点路径</button></p> : <p className="wb-muted">保存后会生成此节点的 Markdown 文件。</p>)}
                {!draft && instances.length === 0 && <p className="wb-muted">此节点尚未启动，没有运行快照。</p>}
            </section>}
            {!!checks?.length && <section className="wb-section"><details><summary>整体验收条件</summary><ul>{checks.map((check, i) => <li key={i}>{check}</li>)}</ul></details></section>}
            {run?.specRef && !draft && <section className="wb-section"><span className="wb-kicker">INPUT / 输入规格</span><h3>正式规格 · V{run.specRef.version}</h3><code>{specPath(run.specRef)}</code><button type="button" onClick={() => onCopy(specPath(run.specRef!))}>复制相对路径</button></section>}
            {deliver && !draft && <section className="wb-section"><span className="wb-kicker wb-success">DELIVERED / 已交付</span><h3>受审交付</h3>{workspacePath && <p>工作区：<code>{workspacePath}</code></p>}<p>受审提交：<code>{run.review?.reviewedCommit}</code></p></section>}
            {!draft && run?.phase === 'merged_pending_review' && <p className="wb-warning">代码已合入工作区，尚未完成验收。</p>}
            {!selection && !questions.length && <p className="wb-muted">{draft ? '选择节点后编辑角色和任务说明；拖动节点或从右侧端口拉出连线。' : '点选节点可查看角色、任务和运行实例。可调整布局；运行记录不变。'}</p>}
        </div>
    </aside>;
}
