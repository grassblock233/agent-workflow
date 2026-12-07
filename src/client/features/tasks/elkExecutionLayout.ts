import type {ELK, ElkExtendedEdge, ElkNode} from 'elkjs/lib/elk-api';
import type {LayoutGraph, LayoutResult} from './executionLayout';

export async function computeExecutionLayout(elk: Pick<ELK, 'layout'>, {nodes, edges}: LayoutGraph): Promise<LayoutResult> {
    const idByKey = new Map(nodes.map(({id}, index) => [id, `node-${index}`]));
    const forward = edges.filter(({source, target, feedback}) => !feedback && idByKey.has(source) && idByKey.has(target));
    const graph: ElkNode = {
        id: 'execution',
        layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.direction': 'DOWN',
            'elk.edgeRouting': 'ORTHOGONAL',
            'elk.padding': '[top=0,left=0,bottom=0,right=0]',
            'elk.spacing.nodeNode': '42',
            'elk.layered.spacing.nodeNodeBetweenLayers': '56',
            'elk.layered.spacing.edgeEdgeBetweenLayers': '14',
            'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
            'elk.separateConnectedComponents': 'false',
            'elk.randomSeed': '1',
        },
        children: nodes.map(({id, width, height}) => {
            const key = idByKey.get(id)!;
            return {id: key, width, height, layoutOptions: {'elk.portConstraints': 'FIXED_POS'}, ports: [
                {id: `${key}-in`, width: 0, height: 0, x: width / 2, y: 0, layoutOptions: {'elk.port.side': 'NORTH'}},
                {id: `${key}-out`, width: 0, height: 0, x: width / 2, y: height, layoutOptions: {'elk.port.side': 'SOUTH'}},
            ]};
        }),
        edges: forward.map(({source, target}, index) => ({
            id: `edge-${index}`, sources: [`${idByKey.get(source)}-out`], targets: [`${idByKey.get(target)}-in`],
        })),
    };
    const result = await elk.layout(graph);
    const byKey = new Map(result.children?.map(node => [node.id, node]));
    const positions = Object.fromEntries(nodes.map(({id}) => {
        const placed = byKey.get(idByKey.get(id)!);
        if (placed?.x === undefined || placed.y === undefined || !Number.isFinite(placed.x) || !Number.isFinite(placed.y)) {
            throw new Error('布局未返回有效节点坐标');
        }
        return [id, {x: placed.x, y: placed.y}];
    }));
    const byEdge = new Map(result.edges?.map(edge => [edge.id, edge as ElkExtendedEdge]));
    const routes = Object.fromEntries(forward.flatMap(({id}, index) => {
        const sections = byEdge.get(`edge-${index}`)?.sections;
        if (sections?.length !== 1) return [];
        const {startPoint, bendPoints, endPoint} = sections[0];
        return [[id, [startPoint, ...(bendPoints ?? []), endPoint]]];
    }));
    return {positions, routes};
}
