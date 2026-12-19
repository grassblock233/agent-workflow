import {
  DIRECTORY_PURPOSES,
  EDIT_ACTIONS,
  FAULT_ACTIONS,
  MENU_ACTIONS,
  REVEAL_KINDS,
  WINDOW_ACTIONS,
  type DirectoryPurpose,
  type EditAction,
  type FaultAction,
  type MenuAction,
  type RevealItem,
  type WindowAction,
} from '../shared/bridge';

const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function valueOf(value: unknown): string | null {
  return typeof value === 'string' && ID.test(value) ? value : null;
}

function enumOf<T extends string>(value: unknown, values: readonly T[]): T | null {
  return typeof value === 'string' && (values as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

export function validateWindowAction(value: unknown): WindowAction | null {
  return enumOf(value, WINDOW_ACTIONS);
}

export function validateDirectoryPurpose(value: unknown): DirectoryPurpose | null {
  return enumOf(value, DIRECTORY_PURPOSES);
}

export function validateFaultAction(value: unknown): FaultAction | null {
  return enumOf(value, FAULT_ACTIONS);
}

export function validateEditAction(value: unknown): EditAction | null {
  return enumOf(value, EDIT_ACTIONS);
}

export function validateMenuAction(value: unknown): MenuAction | null {
  return enumOf(value, MENU_ACTIONS);
}

export function validateProjectId(value: unknown): string | null {
  return valueOf(value);
}

export function validateWorkflowId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return valueOf(value) ?? null;
}

export function validateRunId(value: unknown): string | null {
  return valueOf(value);
}

export function validateRequestId(value: unknown): string | null {
  return valueOf(value);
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

/** 外部链接只接受不含用户信息的 HTTP(S) 地址；其余协议与格式一律拒绝。 */
export function validateExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  return url.toString();
}
