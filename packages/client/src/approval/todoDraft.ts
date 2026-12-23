import type { Answer, Interaction } from '@weave/contracts';
import { projects } from '../api/projects';
import { errorCode, simpleError } from '../projects/logic';
import {
  applyServerDraft, cleanAnswers, clearLocalDraft, isQuestionInteraction, loadLocalDraft,
  sameAnswers, type DraftRecord,
} from './questionQueue';

const openDrafts = new Map<string, TodoDraft>();

export function todoDraft(item: Interaction): TodoDraft {
  return openDrafts.get(item.id) ?? new TodoDraft(item);
}

function load(key: string): DraftRecord | undefined {
  try {
    const record = JSON.parse(sessionStorage.getItem(key) ?? 'null') as DraftRecord | null;
    if (record && Number.isInteger(record.baseRevision) && record.answers) return record;
  } catch {
    // The server draft still works when session storage is unavailable.
  }
}

function restore(item: Interaction, key: string): DraftRecord {
  const stored = load(key);
  if (stored) {
    return stored.dirty || stored.baseRevision > item.revision ? stored : applyServerDraft(item);
  }
  // 旧版问题卡只备份答案。若两边都有不同输入，0 表示基准未知，先让用户确认。
  const previous = isQuestionInteraction(item) && loadLocalDraft(item.id);
  if (previous && !sameAnswers(cleanAnswers(item, previous), item.draft ?? {})) {
    return { answers: previous, baseRevision: item.draft ? 0 : item.revision, dirty: true };
  }
  return applyServerDraft(item);
}

type State = {
  record: DraftRecord;
  server: Interaction;
  saving: boolean;
  submitting: boolean;
  submitted: boolean;
  error: string;
  syncError: string;
  conflict: boolean;
};

/** Keep one writer per interaction, including across closing and immediately reopening the dialog. */
export class TodoDraft {
  private readonly key: string;
  private readonly listeners = new Set<() => void>();
  private state: State;
  private timer?: ReturnType<typeof setTimeout>;
  private saving?: Promise<void>;
  private online = false;
  private refresh?: () => void;

  constructor(item: Interaction) {
    this.key = 'weave.todoDraft.' + item.id;
    this.state = {
      record: restore(item, this.key),
      server: item,
      saving: false,
      submitting: false,
      submitted: false,
      error: '',
      syncError: '',
      conflict: false,
    };
    this.reconcile();
  }

  snapshot = () => this.state;

  subscribe = (listener: () => void) => {
    openDrafts.set(this.state.server.id, this);
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      this.cancelTimer();
      void this.flush();
      this.release();
    };
  };

  private change(next: Partial<State>) {
    this.state = { ...this.state, ...next };
    this.listeners.forEach((listener) => listener());
  }

  private persist(record?: DraftRecord) {
    try {
      if (record) sessionStorage.setItem(this.key, JSON.stringify(record));
      else sessionStorage.removeItem(this.key);
      if (isQuestionInteraction(this.state.server)) clearLocalDraft(this.state.server.id);
    } catch {
      // Keep editing in memory if session storage is unavailable.
    }
  }

  private backup(record: DraftRecord, awaitingSnapshot = false) {
    this.persist(record.dirty || awaitingSnapshot ? record : undefined);
    this.change({ record });
  }

  private release() {
    if (!this.listeners.size && !this.saving && !this.state.submitting &&
        openDrafts.get(this.state.server.id) === this) {
      openDrafts.delete(this.state.server.id);
    }
  }

  update(item: Interaction, online: boolean, refresh: () => void) {
    const reconnected = online && !this.online;
    this.online = online;
    this.refresh = refresh;
    const server = this.state.server;
    if (item.revision > server.revision ||
        (item.revision === server.revision && server.status === 'Pending' && item.status !== server.status))
      this.change({ server: item });
    this.reconcile();
    if (!this.state.record.dirty && item.revision >= this.state.record.baseRevision) this.persist();
    if (reconnected) this.schedule();
  }

  private reconcile() {
    const { record, server, submitted, submitting, conflict } = this.state;
    if (server.status !== 'Pending') {
      this.cancelTimer();
      if (record.dirty) this.backup({ ...record, dirty: false });
      return;
    }
    if (submitted || submitting || this.saving || server.revision <= record.baseRevision) return;
    if (record.dirty && !sameAnswers(cleanAnswers(server, record.answers), server.draft ?? {})) {
      if (!conflict) this.change({ conflict: true });
      return;
    }
    this.backup(applyServerDraft(server));
    this.change({ conflict: false, syncError: '' });
  }

  edit(answers: Answer) {
    if (this.state.submitting || this.state.submitted) return;
    this.backup({ ...this.state.record, answers, dirty: true });
    if (this.state.error) this.change({ error: '' });
    this.schedule();
  }

  resolveConflict(keep: boolean) {
    const { record, server } = this.state;
    this.backup(keep ? { ...record, baseRevision: server.revision } : applyServerDraft(server));
    this.change({ conflict: false, error: '', syncError: '' });
    if (keep) this.schedule();
  }

  private cancelTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule() {
    this.cancelTimer();
    if (this.canSave()) this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 700);
  }

  private canSave() {
    const { record, server, conflict, submitted, submitting } = this.state;
    return this.online && record.dirty && server.status === 'Pending' &&
      !conflict && !submitted && !submitting;
  }

  private async flush() {
    if (this.saving || !this.canSave()) return;
    const { record, server } = this.state;
    const save = this.save(server, record);
    this.saving = save;
    this.change({ saving: true });
    await save;
    this.saving = undefined;
    this.change({ saving: false });
    this.reconcile();
    if (this.state.record.answers !== record.answers && !this.timer && this.canSave()) {
      void this.flush();
    }
    this.release();
  }

  private async save(server: Interaction, record: DraftRecord) {
    try {
      const result = await projects.interactionDraft(server.id, cleanAnswers(server, record.answers), record.baseRevision);
      if (this.state.server.status !== 'Pending') return;
      const latest = this.state.record;
      this.backup({
        ...latest,
        baseRevision: result.revision,
        dirty: latest.answers !== record.answers,
      }, server.revision < result.revision);
      if (result.revision >= this.state.server.revision) this.change({ server: result });
      this.change({ syncError: '' });
    } catch (failure) {
      if (this.state.server.status !== 'Pending') return;
      const conflict = errorCode(failure) === 'INTERACTION_CONFLICT';
      this.change({
        conflict: this.state.conflict || conflict,
        syncError: conflict ? '正在核对待办的最新版本。' : '草稿同步失败，已保留当前输入。',
      });
      if (conflict || errorCode(failure) === 'STALE_INTERACTION' ||
          errorCode(failure) === 'INTERACTION_NOT_FOUND') this.refresh?.();
    }
  }

  async submit(refresh: () => void) {
    const { server, conflict, submitting, submitted } = this.state;
    if (!this.online || conflict || submitting || submitted || server.status !== 'Pending') return false;
    this.cancelTimer();
    this.change({ submitting: true, error: '' });
    try {
      await this.saving;
      const latest = this.state;
      if (!this.online || latest.conflict || latest.server.status !== 'Pending' ||
          latest.server.revision > latest.record.baseRevision) return false;
      const result = await projects.interactionAnswer(
        server.id, cleanAnswers(latest.server, latest.record.answers), latest.record.baseRevision,
      );
      this.backup({ ...latest.record, baseRevision: result.revision, dirty: false });
      this.change({ submitted: true, syncError: '' });
      return true;
    } catch (failure) {
      this.change({
        error: simpleError(failure, '提交回答失败，请重试。'),
        conflict: errorCode(failure) === 'INTERACTION_CONFLICT',
      });
      return false;
    } finally {
      this.change({ submitting: false });
      this.reconcile();
      if (this.listeners.size) this.schedule();
      else void this.flush();
      this.release();
      refresh();
    }
  }
}
