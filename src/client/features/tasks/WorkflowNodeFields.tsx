import Icon from '../../shared/components/Icon';
import {useState} from 'react';
import {nodeNames, type Diagram, type Link} from './model';

export default function WorkflowNodeFields({diagram, selection, disabled, onSelect, onChange, onConnect, onRemove}: {
    diagram: Diagram;
    selection?: string;
    disabled: boolean;
    onSelect: (id: string) => void;
    onChange: (change: (diagram: Diagram) => Diagram) => void;
    onConnect: (from: string, to: string) => void;
    onRemove: (edge: Link) => void;
}) {
    const node = diagram.nodes.find(item => item.id === selection);
    const agent = diagram.agents.find(item => item.id === node?.agentId);
    const labels = new Map(diagram.nodes.map(item => [
        item.id, diagram.agents.find(candidate => candidate.id === item.agentId)?.role || item.label || nodeNames[item.id] || item.id,
    ]));
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    const source = labels.has(from) ? from : '';
    const target = labels.has(to) ? to : '';
    const options = () => Array.from(labels, ([id, label]) => <option key={id} value={id}>{label}</option>);

    return <fieldset disabled={disabled} className="workflow-node-fields">
        <legend>节点与依赖</legend>
        <label>选择节点<select value={selection ?? ''} onChange={event => onSelect(event.target.value)}>
            <option value="">选择…</option>{options()}</select></label>
        {agent && ([['role', '角色显示名'], ['task', '任务说明'], ['prompt', '角色提示词']] as const).map(([key, name]) =>
            <label key={key}>{name}<textarea rows={key === 'role' ? 1 : 3} value={agent[key]} onChange={event => {
                const text = event.target.value;
                onChange(current => ({...current, agents: current.agents.map(item => item.id === agent.id ? {...item, [key]: text} : item)}));
            }}/></label>)}
        {node && !agent && ([['label', '显示名'], ['detail', '说明']] as const).map(([key, name]) =>
            <label key={key}>{name}<textarea rows={key === 'label' ? 1 : 3} value={node[key] ?? ''} onChange={event => {
                const text = event.target.value;
                onChange(current => ({...current, nodes: current.nodes.map(item => item.id === node.id ?
                    {...item, [key]: key === 'label' && !text.trim() ? undefined : text} : item)}));
            }}/></label>)}
        <details><summary>编辑依赖</summary>
            <label>前置节点<select value={source} onChange={event => setFrom(event.target.value)}>
                <option value="">选择…</option>{options()}</select></label>
            <label>后续节点<select value={target} onChange={event => setTo(event.target.value)}>
                <option value="">选择…</option>{options()}</select></label>
            <div className="workflow-node-buttons">
                <button type="button" className="tasks-ghost" disabled={!source || !target} onClick={() => onConnect(source, target)}>添加依赖</button>
                {diagram.edges.filter(edge => edge.from === selection || edge.to === selection).map(edge =>
                    <button key={edge.from + '>' + edge.to} type="button" className="tasks-ghost" onClick={() => onRemove(edge)}>
                        移除 {labels.get(edge.from)} <Icon name="arrow-right" size={13}/> {labels.get(edge.to)}</button>)}
            </div>
        </details>
    </fieldset>;
}
