export type SkillFsErrorCode =
  | 'SKILL_INVALID'
  | 'SKILL_NOT_FOUND'
  | 'SKILL_CONFLICT'
  | 'SKILL_DIGEST_CHANGED'
  | 'SKILL_PATH_DENIED'
  | 'SKILL_SYMLINK_DENIED'
  | 'SKILL_SPECIAL_FILE'
  | 'SKILL_TOO_MANY_FILES'
  | 'SKILL_BUNDLE_TOO_LARGE'
  | 'SKILL_INSTRUCTION_TOO_LARGE'
  | 'SKILL_READ_FAILED'
  | 'SKILL_SOURCE_READONLY'
  | 'SKILL_PREVIEW_NOT_FOUND'
  | 'SKILL_PREVIEW_EXPIRED'
  | 'SKILL_RESOURCE_NOT_FOUND'
  | 'SKILL_RESOURCE_UNSUPPORTED';

export class SkillFsError extends Error {
  readonly code: SkillFsErrorCode;
  readonly details?: unknown;

  constructor(code: SkillFsErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'SkillFsError';
    this.code = code;
    this.details = details;
  }
}

export function isSkillFsError(error: unknown): error is SkillFsError {
  return error instanceof SkillFsError;
}
