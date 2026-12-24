import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { graph as projectFrame } from '../src/projection';
import type { Frame, Graph } from '@weave/workflow';
import { prepareTextGraph } from '@weave/workflow/graph';

test('任务编排与执行在子帧创建前后都保留编辑时的端口名', () => {
  const workflow = JSON.parse(readFileSync('templates/workflows/task-execution/text.json', 'utf8'));
  const { graph } = prepareTextGraph(workflow.graph);
  const execution = (g: Graph) => g.nodes.find(n => n.id === 'execution')!.config.graph as Graph;
  const frame: Frame = {
    id: 'root', graph, status: 'running', input: {}, history: [], iteration: 0,
    slots: {
      execution: { id: 's', node: 'execution', status: 'pending', revision: 0, round: 1, state: {} },
    },
  };
  for (const started of [false, true]) {
    if (started) {
      frame.slots.execution.status = 'expanded';
      frame.slots.execution.child = { ...frame, graph: execution(graph), id: 'child', slots: {} };
    }
    const root = projectFrame(frame, workflow.graph);
    const nested = root.portLabels?.execution.child;
    if (started) assert.equal(nested, undefined);
    const labels = started ? root.slots[0].child?.portLabels : nested;
    assert.deepEqual(labels?.lead.inputs, { design: '设计规格', feedback: '审查意见' });
    assert.equal(labels?.reviewer.inputs?.candidate, '候选提交说明');
  }
});
