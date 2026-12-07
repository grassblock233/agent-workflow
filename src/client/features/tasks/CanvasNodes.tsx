import {useLayoutEffect, useRef} from 'react';
import {useReactFlow, type Node} from '@xyflow/react';

// React Flow owns transient drag positions and measurements. Sync only changes from the canvas model.
export default function CanvasNodes<NodeType extends Node>({nodes}: {nodes: NodeType[]}) {
    const {setNodes} = useReactFlow<NodeType>();
    const previous = useRef(nodes);
    useLayoutEffect(() => {
        if (previous.current === nodes) return;
        const before = new Map(previous.current.map(node => [node.id, node]));
        previous.current = nodes;
        setNodes(current => {
            const live = new Map(current.map(node => [node.id, node]));
            return nodes.map(node => {
                const existing = live.get(node.id);
                if (!existing) return node;
                if (before.get(node.id) === node) return existing;
                return {...existing, ...node, position: existing.dragging ? existing.position : node.position};
            });
        });
    }, [nodes, setNodes]);
    return null;
}
