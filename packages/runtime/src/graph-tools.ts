import { implement, fail, ok, schema, type Tool } from '@weave/tool';
import type { Graph, GraphEditOperation, GraphEditRecord } from '@weave/workflow';

export type GraphEditorView = {
  frame: string;
  graph: Graph;
  editable: string[];
  active: { node: string; status: string }[];
};

export type GraphToolHost = {
  view: () => GraphEditorView;
  edit: (operations: GraphEditOperation, reason?: string) => GraphEditRecord;
};

/**
 * Tools for a SuperAgent granted `graphEdit`. The host owns authorization, atomic validation and
 * history; these tools only describe the current subgraph and forward one edit batch.
 */
const readGraphDefinition = {
  name: 'read_graph',
  description: '读取当前子图：节点、连线、可编辑节点（未执行）和正在执行的节点。',
  parameters: schema({}),
};

const editGraphDefinition = {
  name: 'edit_graph',
  description:
    '原子修改当前子图：追加节点、修改未执行节点的配置、增删连线。整图校验失败时保持上一版不变；已完成节点不会重放。',
  parameters: schema(
    {
      addNodes: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
      },
      updateNodes: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
      },
      removeNodes: { type: 'array', items: { type: 'string', minLength: 1 } },
      addEdges: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
      },
      removeEdges: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
      },
      reason: { type: 'string' },
    },
    [],
  ),
};

export const graphGuidance = {
  id: 'graph-editing',
  order: 350,
  render(available: ReadonlySet<string>) {
    if (!available.has('edit_graph')) return '';
    return (
      (available.has('read_graph') ? '变更前先读取当前子图。' : '') +
      '按一组完整操作修改图，检查校验结果和返回的图后再推进。'
    );
  },
};

export const graphDefinitions = [readGraphDefinition, editGraphDefinition];

export function graphEditingTools(host: GraphToolHost): Tool[] {
  return [
    implement(readGraphDefinition, () => ok(host.view())),
    implement<{
      addNodes?: unknown[];
      updateNodes?: unknown[];
      removeNodes?: string[];
      addEdges?: unknown[];
      removeEdges?: unknown[];
      reason?: string;
    }>(
      editGraphDefinition,
      (input) => {
        const { reason, ...operations } = input;
        try {
          const record = host.edit(operations as GraphEditOperation, reason);
          return ok({ edit: record, graph: host.view().graph });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const code =
            /^([A-Z][A-Z0-9_]*)/.exec(message)?.[1] ??
            /\b([A-Z][A-Z0-9_]{2,})\b/.exec(message)?.[1] ??
            'INVALID_GRAPH_EDIT';
          return fail(code, { message }, code + ' ' + message);
        }
      },
      {
        guidance: graphGuidance,
      },
    ),
  ];
}
