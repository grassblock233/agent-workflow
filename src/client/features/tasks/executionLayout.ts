import type {Positions} from './model';

export type Point = {x: number; y: number};
export type LayoutNode = {id: string; width: number; height: number};
export type LayoutEdge = {id: string; source: string; target: string; feedback?: boolean};
export type LayoutGraph = {nodes: LayoutNode[]; edges: LayoutEdge[]};
export type LayoutResult = {positions: Positions; routes: Record<string, Point[]>};
export type PlacedNode = LayoutNode & {position: Point};

const compareId = (a: {id: string}, b: {id: string}) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function layoutSignature(nodes: LayoutNode[], edges: LayoutEdge[]) {
    return JSON.stringify({
        nodes: nodes.map(({id, width, height}) => ({id, width, height})).sort(compareId),
        edges: edges.filter(edge => !edge.feedback).map(({id, source, target}) => ({id, source, target})).sort(compareId),
    } satisfies LayoutGraph);
}

export function layoutCache(compute: (graph: LayoutGraph) => Promise<LayoutResult>, capacity = 24) {
    const cache = new Map<string, Promise<LayoutResult>>();
    return (signature: string) => {
        const existing = cache.get(signature);
        const request = existing ?? Promise.resolve().then(() => compute(JSON.parse(signature)));
        cache.delete(signature);
        cache.set(signature, request);
        if (cache.size > capacity) cache.delete(cache.keys().next().value!);
        if (!existing) void request.catch(() => {
            if (cache.get(signature) === request) cache.delete(signature);
        });
        return request;
    };
}

export function effectivePosition(id: string, fallback: Point, ...overrides: (Positions | undefined)[]) {
    return overrides.find(positions => positions && Object.hasOwn(positions, id))?.[id] ?? fallback;
}

export const samePoint = (a: Point, b: Point) => Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;

export function changedPositions(nodes: {id: string; position: Point}[], next: Positions) {
    return nodes.some(({id, position}) => !samePoint(position, next[id]));
}

export function arrangeDraftPositions<T extends {positions: Positions; dirty: boolean}>(draft: T,
    nodes: {id: string; position: Point}[], next: Positions): T {
    return changedPositions(nodes, next) ? {...draft, positions: {...draft.positions, ...next}, dirty: true} : draft;
}

export async function settleCurrentLayout(
    request: Promise<LayoutResult>, isCurrent: () => boolean,
    apply: (result: LayoutResult) => void, fail: () => void,
) {
    let result: LayoutResult;
    try { result = await request; }
    catch { if (isCurrent()) fail(); return; }
    if (isCurrent()) apply(result);
}

type Box = {left: number; right: number; top: number; bottom: number};
const pad = 7;
const stub = 15;

function box({position: {x, y}, width, height}: PlacedNode): Box {
    return {left: x - pad, right: x + width + pad, top: y - pad, bottom: y + height + pad};
}

function hits(a: Point, b: Point, r: Box) {
    return a.x === b.x
        ? a.x > r.left && a.x < r.right && Math.min(a.y, b.y) < r.bottom && Math.max(a.y, b.y) > r.top
        : a.y > r.top && a.y < r.bottom && Math.min(a.x, b.x) < r.right && Math.max(a.x, b.x) > r.left;
}

function clear(points: Point[], boxes: Box[]) {
    return points.slice(1).every((point, index) => !boxes.some(rect => hits(points[index], point, rect)));
}

function compact(points: Point[]) {
    const result: Point[] = [];
    for (const point of points) {
        const [a, b] = result.slice(-2);
        if (b && samePoint(b, point)) continue;
        if (a && b && (a.x === b.x && b.x === point.x && (b.y - a.y) * (point.y - b.y) > 0 ||
            a.y === b.y && b.y === point.y && (b.x - a.x) * (point.x - b.x) > 0)) result.pop();
        result.push(point);
    }
    return result;
}

function pathLength(points: Point[]) {
    return points.slice(1).reduce((sum, point, index) => sum + Math.abs(point.x - points[index].x) + Math.abs(point.y - points[index].y), 0);
}

export function routePlacedEdges(nodes: PlacedNode[], edges: LayoutEdge[], automatic?: LayoutResult) {
    if (!edges.length) return {};
    const byId = new Map(nodes.map(node => [node.id, node]));
    const boxes = nodes.map(box);
    const left = Math.min(...boxes.map(rect => rect.left));
    const right = Math.max(...boxes.map(rect => rect.right));
    const top = Math.min(...boxes.map(rect => rect.top));
    const bottom = Math.max(...boxes.map(rect => rect.bottom));
    const xChannels = [...new Set(boxes.flatMap(rect => [rect.left, rect.right]))].filter(x => left < x && x < right);
    const yChannels = [...new Set(boxes.flatMap(rect => [rect.top, rect.bottom]))];
    let forwardLane = 0;
    let feedbackLane = 0;
    const routes: Record<string, Point[]> = {};
    for (const edge of [...edges].sort(compareId)) {
        const from = byId.get(edge.source);
        const to = byId.get(edge.target);
        if (!from || !to) continue;
        const feedback = !!edge.feedback;
        const start = feedback ? {x: from.position.x + from.width, y: from.position.y + from.height / 2}
            : {x: from.position.x + from.width / 2, y: from.position.y + from.height};
        const end = {x: to.position.x + to.width / 2, y: to.position.y};
        const a = feedback ? {x: start.x + stub, y: start.y} : {x: start.x, y: start.y + stub};
        const b = {x: end.x, y: end.y - stub};
        // Endpoint cards are checked separately (the handle stubs enter/leave them by design).
        const obstacles = boxes.filter((_, index) => nodes[index] !== from && nodes[index] !== to);
        const prefixClear = clear([start, a], obstacles) && clear([b, end], obstacles);
        const sourceRect = boxes[nodes.indexOf(from)];
        const targetRect = boxes[nodes.indexOf(to)];
        const allObstacles = [...obstacles, sourceRect, targetRect];
        const engineRoute = automatic?.routes[edge.id];
        if (!feedback && engineRoute?.length && samePoint(engineRoute[0], start) && samePoint(engineRoute.at(-1)!, end) &&
            clear(engineRoute, obstacles)) {
            routes[edge.id] = engineRoute;
            continue;
        }
        let best: Point[] | undefined;
        let cost = Infinity;
        function consider(inner: Point[]) {
            if (!prefixClear || !clear(inner, allObstacles)) return;
            const points = compact([start, ...inner, end]);
            const score = pathLength(points) + points.length * 12;
            if (score < cost) { best = points; cost = score; }
        }
        const viaRow = (y: number) => [a, {x: a.x, y}, {x: b.x, y}, b];
        const middle = viaRow((a.y + b.y) / 2);
        if (!feedback) {
            consider(middle);
            if (best) { routes[edge.id] = best; continue; }
            for (const y of [a.y, b.y, ...yChannels]) consider(viaRow(y));
            for (const x of xChannels) consider([a, {x, y: a.y}, {x, y: b.y}, b]);
        }
        const offset = feedback ? 46 + feedbackLane++ * 12 : 22 + forwardLane * 9;
        const lanes = feedback ? [right + offset] : [left - offset, right + offset];
        const rowsAround = (y: number) => [y, ...yChannels.filter(value => Math.abs(value - y) <= 2 * stub)
            .sort((a, b) => Math.abs(a - y) - Math.abs(b - y)).slice(0, 6), top - offset, bottom + offset];
        if (!best) {
            for (const lane of lanes) for (const exit of rowsAround(a.y)) for (const entry of rowsAround(b.y)) {
                consider([a, {x: a.x, y: exit}, {x: lane, y: exit}, {x: lane, y: entry}, {x: b.x, y: entry}, b]);
            }
            if (!feedback) forwardLane++;
        }
        const outside = [a, {x: lanes[0], y: a.y}, {x: lanes[0], y: b.y}, b];
        // A manually overlapping card can cover a handle completely; keep its edge selectable.
        routes[edge.id] = best ?? compact([start, ...(feedback || a.y > b.y ? outside : middle), end]);
    }
    return routes;
}

export function followHandles(route: Point[] | undefined, start: Point, end: Point, feedback: boolean) {
    const middle = (start.y + end.y) / 2;
    if (!route?.length || Math.abs(route[0].x - start.x) > 6 || Math.abs(route[0].y - start.y) > 6 ||
        Math.abs(route.at(-1)!.x - end.x) > 6 || Math.abs(route.at(-1)!.y - end.y) > 6) {
        const lane = Math.max(start.x + stub, end.x + stub, ...(route ?? []).map(point => point.x));
        return compact(feedback
            ? [start, {x: lane, y: start.y}, {x: lane, y: end.y - stub}, {x: end.x, y: end.y - stub}, end]
            : [start, {x: start.x, y: middle}, {x: end.x, y: middle}, end]);
    }
    const bends = route.slice(1, -1);
    const first = bends[0] ?? end;
    const last = bends.at(-1) ?? start;
    const firstVertical = route[0].x === route[1]?.x;
    const lastVertical = route.at(-2)?.x === route.at(-1)?.x;
    if (!bends.length) return compact(firstVertical
        ? [start, {x: start.x, y: middle}, {x: end.x, y: middle}, end]
        : [start, {x: end.x, y: start.y}, end]);
    return compact([start, firstVertical ? {x: start.x, y: first.y} : {x: first.x, y: start.y},
        ...bends, lastVertical ? {x: end.x, y: last.y} : {x: last.x, y: end.y}, end]);
}
