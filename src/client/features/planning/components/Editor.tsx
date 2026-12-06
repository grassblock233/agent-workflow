import {useEffect, useRef, useState, type ReactNode} from 'react';
import {current, defaults, validatePlan, type Workflow, type Plan, type Agent} from '../../../../shared/domain';
import Graph, {positions} from './Graph';
import Inspector from './Inspector';
import PlanningDetails from './PlanningDetails';
import {stageIds, stageOf} from '../../../../shared/planning';
import PlanComparison from './PlanComparison';
import {api} from '../api';
import {confirmState, saveState} from '../editorState';
import Icon from '../../../shared/components/Icon';
import Presence from './Presence';
import FloatingNotice from './FloatingNotice';
import Dialog, {dialogIsOpen, useConfirm} from './Dialog';
import {questionRoundKey} from '../questionState';
import {updateDependency, type Dependency} from '../dependencies';

type Notice = {text: string; tone: 'saved' | 'confirmed'; requirementVersion: number};

export default function Editor({w, onUpdate, onError, regenerate}: {
    w: Workflow;
    onUpdate: (w: Workflow) => void;
    onError: (e: string) => void;
    regenerate: ReactNode
}) {
    const [detailsOpen, setDetailsOpen] = useState(false), [focusMode, setFocusMode] = useState(false);
    const ask = useConfirm();
    const seenQuestions = useRef(new Set<string>());
    const [pendingQuestions, setPendingQuestions] = useState('');
    const round = questionRoundKey(w);
    const waiting = !!w.job && ['waiting', 'issues'].includes(w.job.status) && w.job.requirement.version === w.requirement.version;
    useEffect(() => {
        const escape = (event: KeyboardEvent) => {if (event.key === 'Escape' && !dialogIsOpen()) setFocusMode(false)};
        window.addEventListener('keydown', escape);
        return () => window.removeEventListener('keydown', escape)
    }, []);
    const saved = current(w);
    // An empty editing surface contains system stages only, never partial tasks.
    const revision = saved || {id: '', number: 0, createdAt: '', confirmedAt: undefined, plan: {
        pm: {goal: '', audience: '', deliverables: [], constraints: [], exclusions: [], assumptions: [], criteria: [], tasks: []},
        agents: [], rationale: '', model: 'deepseek-flash', effort: 'high', requirementVersion: w.requirement.version, settings: defaults
    } as Plan};
    const key = 'weave-draft-' + w.id;
    const [draft, setDraft] = useState<Plan>(() => {
        try {
            const d = JSON.parse(localStorage.getItem(key) || 'null');
            return saved && d?.plan || structuredClone(revision.plan)
        } catch {
            return structuredClone(revision.plan)
        }
    });
    const [base, setBase] = useState(() => {
        try {
            return JSON.parse(localStorage.getItem(key) || 'null')?.base || revision.id
        } catch {
            return revision.id
        }
    });
    const [past, setPast] = useState<Plan[]>([]), [future, setFuture] = useState<Plan[]>([]), [tab, setTab] = useState('graph'), [selected, setSelected] = useState<string>(stageIds.pm), [stored, setStored] = useState(''), [layout, setLayout] = useState(w.layout), [busy, setBusy] = useState(false), [notice, setNotice] = useState<Notice>(), [confirming, setConfirming] = useState(false), [saving, setSaving] = useState(false);
    const dirty = !!saved && JSON.stringify(draft) !== JSON.stringify(revision.plan), conflict = !!saved && !!base && base !== revision.id;
    const req = w.requirements.find(x => x.version === draft.requirementVersion) || w.requirement,
        findings = validatePlan(draft, req);
    const active = ['analyzing', 'orchestrating'].includes(w.job?.status || '');
    const confirmed = !!revision.confirmedAt && revision.plan.requirementVersion === w.requirement.version;
    const confirmUi = confirmState({
        confirmed,
        confirming,
        busy,
        active,
        dirty,
        conflict,
        candidate: !!w.candidate,
        findings,
        requirementVersion: w.requirement.version,
        revisionRequirementVersion: revision.plan.requirementVersion,
        jobStatus: w.job?.status
    });
    const saveUi = saveState({saving, busy, active, conflict, dirty, findings});
    useEffect(() => {
        if (!waiting) {setPendingQuestions(''); return}
        const open = () => {
            if (seenQuestions.current.has(round)) return;
            if (dialogIsOpen()) {setPendingQuestions(round); return}
            seenQuestions.current.add(round); setPendingQuestions('');
            setSelected(stageIds[w.job!.stage === 'pm' ? 'pm' : 'orchestrator']); setDetailsOpen(true)
        };
        const timer = window.setTimeout(open, 0);
        window.addEventListener('weave-dialog-change', open);
        return () => {clearTimeout(timer); window.removeEventListener('weave-dialog-change', open)}
    }, [waiting, round]);
    useEffect(() => {
        if (selected && !stageOf(selected) && !draft.pm.tasks.some(t => t.id === selected)) setSelected(stageIds.pm);
    }, [draft.pm.tasks, selected]);
    useEffect(() => {
        if (saved && !base) {setDraft(structuredClone(saved.plan)); setBase(saved.id)}
    }, [saved, base]);

    useEffect(() => {
        try {
            if (dirty || conflict) {
                localStorage.setItem(key, JSON.stringify({base, plan: draft}));
                setStored('草稿已保留')
            } else {
                localStorage.removeItem(key);
                setStored('已保存')
            }
        } catch {
            setStored('草稿保留失败，请勿关闭页面')
        }
    }, [draft, base, key, dirty, conflict]);
    useEffect(() => {
        const warn = (e: BeforeUnloadEvent) => {
            if (dirty) {
                e.preventDefault();
                e.returnValue = ''
            }
        };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn)
    }, [dirty]);

    function change(p: Plan) {
        setPast(v => [...v.slice(-49), draft]);
        setFuture([]);
        setDraft(p);
        setNotice(undefined)
    }

    function taskChange(t: Plan['pm']['tasks'][number]) {
        change({...draft, pm: {...draft.pm, tasks: draft.pm.tasks.map(x => x.id === t.id ? t : x)}})
    }

    function editDependency(previous: Dependency, next?: Dependency) {
        const result = updateDependency(draft, previous, next);
        if (!result.error && result.plan !== draft) change(result.plan);
        return result.error
    }

    function editNode(id: string) {
        setSelected(id);
        setDetailsOpen(true)
    }

    function duplicateTask(id: string) {
        const source = draft.pm.tasks.find(t => t.id === id);
        if (!source || !saved) return;
        const copy = {...structuredClone(source), id: 'T-' + crypto.randomUUID().slice(0, 6), title: source.title + '（副本）'};
        change({...draft, pm: {...draft.pm, tasks: [...draft.pm.tasks, copy]}});
        const origin = layout[id] || positions(draft)[id];
        const next = {...layout, [copy.id]: {x: origin.x + 40, y: origin.y + 240}};
        setLayout(next);
        api<Workflow>(`/workflows/${w.id}/layout`, 'PUT', {layout: next}).then(onUpdate).catch(e => onError(e.message));
        editNode(copy.id)
    }

    function deleteTask(id: string) {
        if (!id || !draft.pm.tasks.some(t => t.id === id)) return;
        change({
            ...draft,
            pm: {
                ...draft.pm,
                tasks: draft.pm.tasks.filter(t => t.id !== id).map(t => ({
                    ...t,
                    dependsOn: t.dependsOn.filter(x => x !== id)
                }))
            }
        });
        setSelected('')
    }

    function reset(plan = revision.plan, id = revision.id) {
        setDraft(structuredClone(plan));
        setBase(id);
        setPast([]);
        setFuture([]);
        setNotice(undefined);
        localStorage.removeItem(key)
    }

    async function action(path: string, body: unknown, clear = false) {
        setBusy(true);
        try {
            const next = await api<Workflow>(`/workflows/${w.id}/${path}`, 'POST', body);
            if (clear) {
                const r = current(next)!;
                reset(r.plan, r.id)
            }
            onUpdate(next);
            return true
        } catch (e) {
            onError((e as Error).message);
            return false
        } finally {
            setBusy(false)
        }
    }

    async function confirmPlan() {
        if (!saved || confirmUi.disabled) return;
        if (!await ask('我已审查当前已保存方案。', {title: '确认方案', confirmLabel: '确认已审查'})) return;
        setConfirming(true);
        try {
            const ok = await action('confirm', {
                expectedVersion: w.version,
                revisionId: revision.id,
                requirementVersion: w.requirement.version
            });
            if (ok) setNotice({
                text: '编排方案已确认；下游 Agent 尚未执行。',
                tone: 'confirmed',
                requirementVersion: w.requirement.version
            })
        } finally {
            setConfirming(false)
        }
    }

    async function savePlan() {
        if (!saved || saveUi.disabled) return;
        setSaving(true);
        try {
            const ok = await action('save', {
                expectedVersion: w.version,
                baseId: base,
                plan: draft
            }, true);
            if (ok && draft.requirementVersion === w.requirement.version) setNotice({
                text: findings.some(f => f.level === 'coverage')
                    ? '方案已保存为新修订；仍有验收条件未覆盖，补齐后才能确认。'
                    : '方案已保存为新修订；确认后才会标记为已确认。',
                tone: 'saved',
                requirementVersion: w.requirement.version
            })
        } finally {
            setSaving(false)
        }
    }

    async function adopt() {
        if (dirty && !await ask('采用候选将替换当前编辑草稿，旧的已保存方案仍保留。继续？', {title: '替换当前草稿？', danger: true})) return;
        void action('candidate', {expectedVersion: w.version, accept: true}, true)
    }

    const agentChange = (a: Agent) => change({...draft, agents: draft.agents.map(x => x.id === a.id ? a : x)});
    return <div className="editor">
        <Presence>{pendingQuestions && waiting && <FloatingNotice onClose={() => {seenQuestions.current.add(round); setPendingQuestions('')}}>有新的问题需要回答，关闭当前弹窗后将自动打开。</FloatingNotice>}</Presence>
        {waiting && <button className="pending-question-entry" onClick={() => {seenQuestions.current.add(round); setPendingQuestions(''); editNode(stageIds[w.job!.stage === 'pm' ? 'pm' : 'orchestrator'])}}>需求待澄清 · 回答问题</button>}
        <div className="editor-head">
            <div><h1>{w.title}</h1><span className="tag"
                title={revision.confirmedAt ? `确认于 ${new Date(revision.confirmedAt).toLocaleString()}` : undefined}>{saved ? `${confirmed && !dirty ? '已确认' : '未确认'} · r${revision.number}` : '规划阶段'}</span><small
                className={stored.includes('失败') ? 'error' : ''}>{stored}</small>
            </div>
            <div className="actions" hidden={!saved}>
                <button className={dirty && !active && !conflict && !findings.some(f => f.level === 'error') ? 'primary' : ''}
                        disabled={saveUi.disabled} title={saveUi.reason || '保存当前编辑为新修订'}
                        onClick={() => void savePlan()}>{saveUi.label}</button>
                <button className={confirmUi.disabled && !confirming ? '' : 'primary'} disabled={confirmUi.disabled}
                        title={confirmUi.reason || '确认当前已保存且校验通过的方案'}
                        onClick={() => void confirmPlan()}>{confirmUi.label}</button>
            </div>
        </div>
        <Presence>{notice && notice.requirementVersion === w.requirement.version &&
        <FloatingNotice tone={notice.tone === 'confirmed' ? 'success' : 'info'} onClose={() => setNotice(undefined)}>
            {notice.text}
        </FloatingNotice>}</Presence>
        {conflict && <div className="warning">草稿基础版本与当前方案冲突，双方内容均保留。
            <button onClick={async () => {
                if (await ask('丢弃本地草稿并加载当前已保存方案？', {title: '放弃本地草稿？', danger: true})) reset()
            }}>使用已保存方案
            </button>
            <button onClick={() => {
                const blob = new Blob([JSON.stringify(draft, null, 2)], {type: 'application/json'}),
                    url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = '保留的草稿.json';
                a.click();
                URL.revokeObjectURL(url)
            }}>导出草稿备份
            </button>
        </div>}
        {draft.requirementVersion !== w.requirement.version &&
            <div className="warning">本方案对应旧需求 v{draft.requirementVersion}，最新为
                v{w.requirement.version}。请根据最新需求重生成后再确认。</div>}
        {w.candidate && <section className="candidate">
            <div><strong>新的候选方案等待审查</strong><p>当前需求 v{revision.plan.requirementVersion} → 候选
                v{w.candidate.requirementVersion} · 任务 {draft.pm.tasks.length} → {w.candidate.pm.tasks.length} ·
                Agent {draft.agents.length} → {w.candidate.agents.length}</p></div>
            <button onClick={() => setTab('compare')}>比较差异</button>
            <button disabled={busy}
                    onClick={() => action('candidate', {expectedVersion: w.version, accept: false})}>放弃候选
            </button>
            <button className="primary" disabled={busy || w.candidate.requirementVersion !== w.requirement.version}
                    onClick={adopt}>采用候选
            </button>
        </section>}
        <nav
            className="tabs">{(saved
                ? [['graph', '编排画布'], ['agents', 'Agent 定义'], ['compare', '版本与候选'], ['regenerate', '重新生成']]
                : [['graph', '编排画布']]).map(([id, name]) =>
            <button key={id} className={tab === id ? 'active' : ''}
                    onClick={() => setTab(id)}>{name}</button>)}</nav>
        {tab === 'graph' && <section className={`canvas-shell${focusMode ? ' canvas-focus' : ''}`} aria-label="编排画布工作区">
            <div className="toolbar canvas-toolbar" role="toolbar" aria-label="画布编辑工具">
                <div className="canvas-tool-group">
                <button className="canvas-add" disabled={!saved} onClick={() => {
                    const id = 'T-' + crypto.randomUUID().slice(0, 6);
                    change({
                        ...draft,
                        pm: {
                            ...draft.pm,
                            tasks: [...draft.pm.tasks, {
                                id,
                                title: '新任务',
                                goal: '',
                                inputs: [{kind: 'requirement', ref: 'spec'}],
                                outputs: ['result'],
                                done: [],
                                criteria: [],
                                dependsOn: [],
                                agentId: ''
                            }]
                        }
                    });
                    editNode(id)
                }}><Icon name="plus" size={16}/> 新增任务
                </button>
                <button disabled={!selected} onClick={() => editNode(selected)}><Icon name="edit" size={16}/> 编辑</button>
                <button disabled={!saved || !draft.pm.tasks.some(t => t.id === selected)} onClick={() => duplicateTask(selected)}><Icon name="copy" size={16}/> 复制</button>
                </div><div className="canvas-tool-group canvas-history">
                <button disabled={!past.length} onClick={() => {
                    setFuture(f => [draft, ...f]);
                    setDraft(past[past.length - 1]);
                    setPast(p => p.slice(0, -1))
                }}>↶ 撤销
                </button>
                <button disabled={!future.length} onClick={() => {
                    setPast(p => [...p, draft]);
                    setDraft(future[0]);
                    setFuture(f => f.slice(1))
                }}>↷ 重做
                </button>
                <button onClick={() => {
                    const l = {...layout, ...positions(draft)};
                    setLayout(l);
                    api<Workflow>(`/workflows/${w.id}/layout`, 'PUT', {layout: l}).then(onUpdate).catch(e => onError(e.message))
                }}>整理布局
                </button>
                </div><div className="canvas-tool-group canvas-view-tools">
                <button aria-label="节点属性" title="节点属性" aria-pressed={detailsOpen} onClick={() => setDetailsOpen(!detailsOpen)}><Icon name="panel" size={16}/><span>属性</span></button>
                <button aria-label={focusMode ? '退出专注' : '专注画布'} title={focusMode ? '退出专注' : '专注画布'} aria-pressed={focusMode} onClick={() => setFocusMode(!focusMode)}><Icon name="expand" size={16}/><span>{focusMode ? '退出专注' : '专注画布'}</span></button>
                </div></div>
            <div className="workspace"><Graph plan={saved ? draft : undefined} job={w.job} viewport={w.viewport} onEdit={editNode} onDuplicate={duplicateTask} onUpdateEdge={editDependency}
                validationNotice={saved && findings.length > 0 ? <details className="canvas-validation">
                    <summary><span aria-hidden="true">!</span>{findings.filter(f => f.level === 'error').length} 项结构错误 · {findings.filter(f => f.level === 'coverage').length} 项覆盖遗漏</summary>
                    <div className="canvas-validation-list">{findings.map((finding, i) => <button key={`${finding.path}-${i}`} onClick={() => {
                        const taskId = finding.path.startsWith('task:')
                            ? finding.path.slice(5)
                            : finding.path.startsWith('criterion:')
                                ? draft.pm.tasks.find(task => task.criteria.includes(finding.path.slice(10)))?.id
                                : undefined;
                        if (taskId) {setSelected(taskId); setDetailsOpen(true)}
                    }}>{finding.path}：{finding.message}</button>)}</div>
                </details> : undefined}
                onViewport={viewport => {
                api<Workflow>(`/workflows/${w.id}/layout`, 'PUT', {viewport}).then(onUpdate).catch(e => onError(e.message))
            }} layout={layout} selected={selected} onSelect={setSelected}
                                              onLayout={l => {
                                                  setLayout(l);
                                                  api<Workflow>(`/workflows/${w.id}/layout`, 'PUT', {layout: l}).then(onUpdate).catch(e => onError(e.message))
                                              }} onConnect={c => {
                if (!c.source || !c.target || stageOf(c.source) || stageOf(c.target)) return;
                const target = draft.pm.tasks.find(t => t.id === c.target)!;
                const p = {
                    ...draft,
                    pm: {
                        ...draft.pm,
                        tasks: draft.pm.tasks.map(t => t.id === c.target ? {
                            ...t,
                            dependsOn: [...new Set([...t.dependsOn, c.source!])]
                        } : t)
                    }
                };
                if (c.source === c.target || validatePlan(p, req).some(f => f.path === 'edges')) {
                    onError('不能建立自环或循环依赖');
                    return
                }
                taskChange({...target, dependsOn: [...new Set([...target.dependsOn, c.source])]})
             }} onDeleteEdge={(from, to) => {
                const error = editDependency({from,to});
                if (error) onError(error)
            }} onDeleteNode={deleteTask}/></div>
            <footer className="canvas-status"><span><i/> {draft.pm.tasks.length} 个任务 · {draft.agents.length} 个 Agent</span></footer>
        </section>}
        {tab === 'agents' && <div className="scroll-content">
            <div className="section-title"><p>角色由编排器按需求生成。</p>
                <button onClick={() => change({
                    ...draft,
                    agents: [...draft.agents, {
                        id: 'A-' + crypto.randomUUID().slice(0, 6),
                        name: '新 Agent',
                        responsibility: '',
                        prompt: '',
                        capabilities: []
                    }]
                })}>＋ 添加 Agent
                </button>
            </div>
            <div className="agent-grid">{draft.agents.map(a => <article className="agent-card" key={a.id}>
                <small>{a.id} · {draft.model} / {draft.effort}</small>{(['name', 'responsibility', 'prompt'] as const).map(k =>
                <label className="field" key={k}>{({name: '角色名称', responsibility: '职责', prompt: '系统提示词'})[k]}<textarea
                    rows={k === 'prompt' ? 5 : 2} value={a[k]}
                    onChange={e => agentChange({...a, [k]: e.target.value})}/></label>)}<label className="field">未来能力需求（每行一项）<textarea
                value={a.capabilities.join('\n')}
                onChange={e => agentChange({...a, capabilities: e.target.value.split('\n').filter(Boolean)})}/></label>
                <p>负责任务：{draft.pm.tasks.filter(t => t.agentId === a.id).map(t => t.title).join('、') || '未分配任务'}</p>
                <button className="danger" onClick={async () => {
                    if (await ask('删除该 Agent 会使相关任务未分配，请重新分配后保存。', {title: '删除 Agent？', danger: true})) change({
                        ...draft,
                        agents: draft.agents.filter(x => x.id !== a.id),
                        pm: {...draft.pm, tasks: draft.pm.tasks.map(t => t.agentId === a.id ? {...t, agentId: ''} : t)}
                    })
                }}>删除 Agent
                </button>
            </article>)}</div>
        </div>}
        {tab === 'compare' && <div className="scroll-content"><h2>版本与候选比较</h2>
            <p>所有历史确认仅对应原需求与原方案。</p>
            {w.candidate ? <PlanComparison before={revision.plan} after={w.candidate}
                oldRequirement={w.requirements.find(r => r.version === revision.plan.requirementVersion)}
                newRequirement={w.requirements.find(r => r.version === w.candidate!.requirementVersion)}/>
                : <p>暂无候选。重新生成后可在此比较。</p>}
            <details><summary>查看完整方案数据</summary><div className="compare-grid">
                <section><h3>当前已保存 r{revision.number}</h3>
                    <pre>{JSON.stringify(revision.plan, null, 2)}</pre>
                </section>
                <section><h3>候选方案 {w.candidate ? '' : '（暂无）'}</h3>
                    <pre>{w.candidate ? JSON.stringify(w.candidate, null, 2) : '重新生成后可在此比较。'}</pre>
                </section>
            </div></details>
            <h3>保存历史</h3>{w.revisions.map(r => <details key={r.id}>
                <summary>r{r.number} · 需求
                    v{r.plan.requirementVersion} · {new Date(r.createdAt).toLocaleString()} {r.confirmedAt ? '· 已确认' : ''}</summary>
                <pre>{JSON.stringify(r.plan, null, 2)}</pre>
            </details>)}</div>}
        <div className="scroll-content" hidden={tab !== 'regenerate'}>{regenerate}</div>
        <Presence>{detailsOpen && <Dialog className="node-dialog" title={stageOf(selected) ? (stageOf(selected) === 'pm' ? '需求分析' : 'AI 编排') : '任务详情'}
            description={stageOf(selected) ? '系统规划阶段 · 问答、结果与配置' : '修改实时保留到方案草稿，正式保存请返回工作台'} onClose={() => setDetailsOpen(false)}
            footer={!stageOf(selected) ? <><span className="dialog-feedback">{stored === '草稿已保留' ? '已保留到草稿' : stored}</span><button className="primary" onClick={() => setDetailsOpen(false)}>完成</button></> : undefined}>
            {stageOf(selected) ? <PlanningDetails key={stageOf(selected)} w={w} stage={stageOf(selected)!} onUpdate={onUpdate} onError={onError}/> : <Inspector plan={draft} req={req} task={draft.pm.tasks.find(t => t.id === selected)} onChange={taskChange} onDelete={() => {deleteTask(selected); setDetailsOpen(false)}}/>}
        </Dialog>}</Presence>
    </div>
}
