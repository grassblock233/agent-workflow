import type {Plan} from '../../../shared/domain.ts';
import {stageIds} from '../../../shared/planning.ts';

export function positions(plan: Plan) {
    const tasks = plan.pm.tasks;
    const byId = new Map(tasks.map(task => [task.id, task]));
    const depths = new Map<string, number>();
    function depth(id: string, path: Set<string>): number {
        const known = depths.get(id);
        if (known !== undefined) return known;
        if (path.has(id)) return 0; // Cyclic drafts remain editable until validation.
        path.add(id);
        const parents = byId.get(id)?.dependsOn.filter(dep => byId.has(dep)) ?? [];
        const level = parents.reduce((max, parent) => Math.max(max, depth(parent, path) + 1), 0);
        path.delete(id);
        depths.set(id, level);
        return level;
    }
    const columns: string[][] = [];
    for (const task of tasks) {
        const level = depth(task.id, new Set());
        (columns[level] ??= []).push(task.id);
    }
    const row = new Map<string, number>();
    const result: Record<string, {x: number; y: number}> = {
        [stageIds.pm]: {x: 0, y: 60}, [stageIds.orchestrator]: {x: 320, y: 60}
    };
    columns.forEach((ids, level) => {
        const preferred = new Map(ids.map((id, index) => {
            const parents = byId.get(id)!.dependsOn.filter(dep => row.has(dep));
            const center = parents.length
                ? parents.reduce((sum, dep) => sum + row.get(dep)!, 0) / parents.length
                : index - (ids.length - 1) / 2;
            return [id, center];
        }));
        ids.sort((a, b) => preferred.get(a)! - preferred.get(b)!);
        ids.forEach((id, index) => {
            const y = index - (ids.length - 1) / 2;
            row.set(id, y);
            result[id] = {x: (level + 2) * 340, y: 60 + y * 250};
        });
    });
    return result;
}
