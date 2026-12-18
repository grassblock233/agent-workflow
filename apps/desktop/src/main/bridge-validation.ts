import {
  DIRECTORY_PURPOSES,
  FAULT_ACTIONS,
  REVEAL_KINDS,
  WINDOW_ACTIONS,
  type DirectoryPurpose,
  type FaultAction,
  type RevealItem,
  type WindowAction,
} from '../shared/bridge';

const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function valueOf(value: unknown): string | null {
  return typeof value === 'string' && ID.test(value) ? value : null;
}

export function validateWindowAction(value: unknown): WindowAction | null {
  return typeof value === 'string' && (WINDOW_ACTIONS as readonly string[]).includes(value)
    ? (value as WindowAction)
    : null;
}

export function validateDirectoryPurpose(value: unknown): DirectoryPurpose | null {
  return typeof value === 'string' && (DIRECTORY_PURPOSES as readonly string[]).includes(value)
    ? (value as DirectoryPurpose)
    : null;
}

export function validateFaultAction(value: unknown): FaultAction | null {
  return typeof value === 'string' && (FAULT_ACTIONS as readonly string[]).includes(value)
    ? (value as FaultAction)
    : null;
}

export function validateProjectId(value: unknown): string | null {
  return valueOf(value);
}

export function validateWorkflowId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return valueOf(value) ?? null;
}

export function validateDirectoryHint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > 4096 || value.includes('\0')) return undefined;
  return value;
}

export function validateRevealItem(value: unknown): RevealItem | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.kind !== 'string' || !(REVEAL_KINDS as readonly string[]).includes(raw.kind))
    return null;
  const item: RevealItem = { kind: raw.kind as RevealItem['kind'] };
  const projectId = validateProjectId(raw.projectId);
  const runId = validateProjectId(raw.runId);
  const artifactId = validateProjectId(raw.artifactId);
  if (raw.projectId !== undefined && !projectId) return null;
  if (raw.runId !== undefined && !runId) return null;
  if (raw.artifactId !== undefined && !artifactId) return null;
  if (projectId) item.projectId = projectId;
  if (runId) item.runId = runId;
  if (artifactId) item.artifactId = artifactId;
  return item;
}
