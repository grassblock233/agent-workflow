import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './fixtures.ts';
import {positions} from '../src/client/features/planning/graphLayout.ts';

test('layout orders parallel tasks by parent and centers the join', () => {
    const plan = structuredClone(fixture);
    plan.pm.tasks = [
        ...['A','B','Y','X','J'].map((id,i) => ({...plan.pm.tasks[0], id, dependsOn: [[],[],['B'],['A'],['X','Y']][i]}))
    ];
    const layout = positions(plan);
    assert.ok(layout.A.y < layout.B.y && layout.X.y < layout.Y.y);
    assert.equal(layout.J.y, (layout.X.y + layout.Y.y) / 2);
    for (const task of plan.pm.tasks) for (const parent of task.dependsOn) assert.ok(layout[parent].x < layout[task.id].x);
});
