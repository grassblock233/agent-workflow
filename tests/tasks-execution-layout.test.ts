import assert from 'node:assert/strict';
import test from 'node:test';
import ELK from 'elkjs/lib/elk.bundled.js';
import {computeExecutionLayout} from '../src/client/features/tasks/elkExecutionLayout.ts';
import {
    arrangeDraftPositions, effectivePosition, followHandles, layoutCache, layoutSignature, routePlacedEdges,
    settleCurrentLayout, type LayoutEdge, type LayoutResult, type PlacedNode, type Point,
} from '../src/client/features/tasks/executionLayout.ts';

const width = 216;
const height = 110;
const cards = (...ids: string[]) => ids.map(id => ({id, width, height}));
const link = (source: string, target: string, feedback = false): LayoutEdge => ({id: `${source}>${target}`, source, target, feedback});
const segments = (points: Point[]) => points.slice(1).map((end, index) => [points[index], end] as const);
const elk = new ELK();

function passesCard(points: Point[], {position: {x, y}, width, height}: PlacedNode) {
    return segments(points).some(([a, b]) => a.x === b.x
        ? x < a.x && a.x < x + width && Math.min(a.y, b.y) < y + height && Math.max(a.y, b.y) > y
        : y < a.y && a.y < y + height && Math.min(a.x, b.x) < x + width && Math.max(a.x, b.x) > x);
}

function assertRoutesClear(nodes: PlacedNode[], edges: LayoutEdge[], routes: LayoutResult['routes']) {
    for (const {id, source, target} of edges) {
        assert.ok(routes[id]?.length >= 2, id);
        assert.ok(segments(routes[id]).every(([a, b]) => a.x === b.x || a.y === b.y), id);
        for (const node of nodes.filter(n => n.id !== source && n.id !== target)) {
            assert.equal(passesCard(routes[id], node), false, `${id} passes ${node.id}`);
        }
    }
}

test('ELK 统一放置分支、汇合、长链和孤立节点，跨层边不穿卡，返工走独立通道', async () => {
    const nodes = cards('plan', 'a', 'b', 'c', 'merge', 'review', 'deliver', 'isolated');
    const forward = [link('plan', 'a'), link('plan', 'b'), link('a', 'c'), link('a', 'merge'), link('b', 'merge'),
        link('c', 'merge'), link('merge', 'review'), link('review', 'deliver')];
    const feedback = [link('review', 'plan', true), link('review', 'a', true)];
    const signature = layoutSignature(nodes, [...forward, ...feedback]);
    assert.equal(signature, layoutSignature([...nodes].reverse(), [...forward].reverse()));
    const result = await computeExecutionLayout(elk, JSON.parse(signature));
    assert.deepEqual(result, await computeExecutionLayout(elk, JSON.parse(signature)));
    assert.deepEqual(Object.keys(result.positions).sort(), nodes.map(n => n.id).sort());
    assert.deepEqual(Object.keys(result.routes).sort(), forward.map(e => e.id).sort());
    const placed = nodes.map(node => ({...node, position: result.positions[node.id]}));
    for (const a of placed) for (const b of placed) if (a.id !== b.id) {
        assert.ok(Math.abs(a.position.x - b.position.x) >= width || Math.abs(a.position.y - b.position.y) >= height);
    }
    for (const {id, source, target} of forward) {
        const from = result.positions[source];
        const to = result.positions[target];
        assert.ok(from.y + height < to.y, id);
        assert.deepEqual(result.routes[id][0], {x: from.x + width / 2, y: from.y + height});
        assert.deepEqual(result.routes[id].at(-1), {x: to.x + width / 2, y: to.y});
    }
    assertRoutesClear(placed, forward, result.routes);
    const routed = routePlacedEdges(placed, [...forward, ...feedback], result);
    assertRoutesClear(placed, [...forward, ...feedback], routed);
    const cardRight = Math.max(...placed.map(n => n.position.x + width));
    const lanes = feedback.map(edge => Math.max(...routed[edge.id].map(p => p.x)));
    assert.ok(lanes.every(x => x > cardRight));
    assert.notEqual(lanes[0], lanes[1]);
});

test('密集层的层间依赖交叉或共享线段少于旧版固定列序和层中折线', async () => {
    const ids = (prefix: string) => Array.from({length: 8}, (_, i) => `${prefix}${i}`);
    const [a, b, c] = ['a', 'b', 'c'].map(ids);
    const nodes = cards(...a, ...b, ...c);
    const edges = a.flatMap((id, i) => [link(id, b[7 - i]), link(b[7 - i], c[i]),
        ...(i % 2 === 0 ? [link(id, b[6 - i]), link(b[6 - i], c[i])] : [])]);
    const result = await computeExecutionLayout(elk, JSON.parse(layoutSignature(nodes, edges)));
    const legacy = Object.fromEntries(nodes.map(({id}, i) => [id, {x: (i % 8) * 252, y: Math.floor(i / 8) * 156}]));
    function conflicts(routes: Record<string, Point[]>) {
        let count = 0;
        for (const [i, edge] of edges.entries()) for (const later of edges.slice(i + 1)) {
            if (edge.source === later.source || edge.target === later.target) continue;
            for (const [a, b] of segments(routes[edge.id])) for (const [c, d] of segments(routes[later.id])) {
                if (a.y === b.y && c.y === d.y && a.y === c.y &&
                    Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) < Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x))) count++;
                else if (a.x === b.x && c.y === d.y && Math.min(c.x, d.x) < a.x && a.x < Math.max(c.x, d.x) &&
                    Math.min(a.y, b.y) < c.y && c.y < Math.max(a.y, b.y)) count++;
                else if (c.x === d.x && a.y === b.y && Math.min(a.x, b.x) < c.x && c.x < Math.max(a.x, b.x) &&
                    Math.min(c.y, d.y) < a.y && a.y < Math.max(c.y, d.y)) count++;
            }
        }
        return count;
    }
    const oldRoutes = Object.fromEntries(edges.map(({id, source, target}) => {
        const from = legacy[source], to = legacy[target];
        const x = from.x + width / 2, endX = to.x + width / 2, y = from.y + height, mid = (y + to.y) / 2;
        return [id, [{x, y}, {x, y: mid}, {x: endX, y: mid}, {x: endX, y: to.y}]];
    }));
    assert.ok(conflicts(result.routes) < conflicts(oldRoutes));
    assertRoutesClear(nodes.map(node => ({...node, position: result.positions[node.id]})), edges, result.routes);
});

test('手动坐标优先，移动经过的障碍或端点时不用过期的折点', () => {
    const nodes = cards('a', 'b', 'obstacle');
    const forward = [link('a', 'b')];
    const positions = {a: {x: 0, y: 0}, b: {x: 0, y: 400}, obstacle: {x: 500, y: 180}};
    const route = [{x: width / 2, y: height}, {x: width / 2, y: 400}];
    const auto = {positions, routes: {'a>b': route}};
    const initial = nodes.map(node => ({...node, position: positions[node.id as keyof typeof positions]}));
    assert.equal(routePlacedEdges(initial, forward, auto)['a>b'], route);
    const moved = initial.map(node => node.id === 'obstacle' ? {...node, position: {x: 0, y: 180}} : node);
    const routed = routePlacedEdges(moved, forward, auto);
    assert.notDeepEqual(routed['a>b'], route);
    assertRoutesClear(moved, forward, routed);
    const start = {x: 185, y: 127}, end = route[1];
    const dragging = followHandles(route, start, end, false);
    assert.deepEqual([dragging[0], dragging.at(-1)], [start, end]);
    assert.ok(segments(dragging).every(([a, b]) => a.x === b.x || a.y === b.y));
    const stored = {a: {x: 80, y: 90}};
    assert.equal(effectivePosition('a', start, stored, positions, auto.positions), stored.a);
    assert.equal(effectivePosition('a', start, undefined, positions, auto.positions), positions.a);
    const draft = {positions, dirty: false, diagram: {nodes, edges: forward}};
    assert.equal(arrangeDraftPositions(draft, initial, positions), draft);
    const arranged = arrangeDraftPositions(draft, initial, {...positions, ...stored});
    assert.equal(arranged.dirty, true);
    assert.equal(arranged.diagram, draft.diagram);
    assert.equal(draft.positions.a.x, 0);
});

test('轮询元数据复用布局；失败可重试，失效作用域不提交结果或错误', async () => {
    const nodes = cards('a', 'b');
    const edges = [link('a', 'b')];
    const signature = layoutSignature(nodes, edges);
    let calls = 0;
    const result = {positions: {}, routes: {}};
    const request = layoutCache(async () => { if (++calls === 1) throw new Error('worker unavailable'); return result; });
    let current = true;
    let applied = 0, errors = 0;
    const settle = (pending: Promise<LayoutResult>) => settleCurrentLayout(pending, () => current, () => {applied++;}, () => {errors++;});
    await settle(request(signature));
    assert.equal(errors, 1);
    const pending = request(signature);
    const afterPoll = layoutSignature(nodes.map(n => ({...n, state: 'done', waiting: 1})), edges);
    assert.equal(request(afterPoll), pending);
    const stale = settle(pending);
    current = false;
    await stale;
    assert.equal(applied, 0);
    await settle(Promise.reject(new Error('old worker failed')));
    assert.equal(errors, 1);
    current = true;
    await settle(request(signature));
    assert.equal(applied, 1);
    assert.equal(calls, 2);
    assert.notEqual(layoutSignature(cards('a', 'b', 'c'), edges), signature);
    assert.notEqual(layoutSignature(nodes.map(n => ({...n, height: 120})), edges), signature);
});
