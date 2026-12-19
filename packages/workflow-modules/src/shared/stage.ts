import type { Execution, Frame, Node, Ports, Slot, Values } from '@weave/workflow';

export type StageParent = { frame: Frame; node: Node; slot: Slot };
export type StageSpec = {
  name: string;
  inputs: Ports;
  outputs: Ports;
  /** Business identifiers carried by the stage node config (never resource versions). */
  fields: readonly string[];
};

function owner(frame: Frame, child: Frame): StageParent | undefined {
  for (const slot of Object.values(frame.slots)) {
    if (slot.child === child) {
      const node = frame.graph.nodes.find((item) => item.id === slot.node);
      return node ? { frame, node, slot } : undefined;
    }
    if (slot.child) {
      const found = owner(slot.child, child);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Internal stage handlers may only run inside the child frame expanded by their owning module slot.
 * The parent module name, the live child relation and the module's persisted state marker must all
 * match so a user-created module node cannot invoke a stage handler as a public node.
 */
export function stageParent(ctx: Execution, module: string, marker: string): StageParent {
  const parent = owner(ctx.run.root, ctx.frame);
  if (
    !parent ||
    parent.node.type !== 'module' ||
    parent.node.config.name !== module ||
    parent.slot.child !== ctx.frame ||
    !Object.hasOwn(parent.slot.state, marker)
  )
    throw Error('UNAUTHORIZED_STAGE');
  return parent;
}

/** Verify an internal stage node carries the identifier of the expansion that owns it. */
export function stageIdentity(config: Values, key: string, expected: string | number) {
  if (config[key] !== expected) throw Error('UNAUTHORIZED_STAGE');
}

/** Drop undefined object fields so a value can travel through a JSON port. */
export function jsonSafe<T>(value: T): T {
  if (Array.isArray(value)) return value.filter((item) => item !== undefined).map(jsonSafe) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      if (item !== undefined) out[key] = jsonSafe(item);
    return out as T;
  }
  return value;
}

function samePorts(value: unknown, expected: Ports) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    JSON.stringify(Object.entries(value).sort()) ===
      JSON.stringify(Object.entries(expected).sort())
  );
}

/**
 * Shape an internal stage from its explicit node config. The generated child graph embeds
 * `config.inputs`/`config.outputs` so read-only clients can render the stage ports, and those maps
 * must match the handler's declared ports exactly.
 */
export function stageSpec(config: Values, spec: StageSpec) {
  if (config.name !== spec.name) throw Error('INVALID_STAGE_CONFIG name');
  for (const key of Object.keys(config))
    if (!['name', 'inputs', 'outputs', ...spec.fields].includes(key))
      throw Error('INVALID_STAGE_FIELD ' + key);
  for (const field of spec.fields)
    if (typeof config[field] !== 'string' && typeof config[field] !== 'number')
      throw Error('INVALID_STAGE_CONFIG ' + field);
  if (!samePorts(config.inputs, spec.inputs)) throw Error('INVALID_STAGE_PORTS inputs');
  if (!samePorts(config.outputs, spec.outputs)) throw Error('INVALID_STAGE_PORTS outputs');
  return { inputs: spec.inputs, outputs: spec.outputs };
}
