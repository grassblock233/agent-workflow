import type { Database, Event } from '@weave/dao';

export type Notice =
  | Event
  | {
      runId: string;
      type: 'stream.delta' | 'stream.gap' | 'artifact.changed' | 'workspace.policy' | 'delivery.changed';
      payload: unknown;
    };

export type PersistedEvent = Event;

/** Core-side event source: live notification fan-out plus persisted replay reads. */
export type RunEventSource = {
  listen(runId: string, onEvent: (event: Notice) => void, onClose: () => void): () => void;
  highWater(runId: string): number;
  page(runId: string, after: number, through: number, limit: number): PersistedEvent[];
};

export class Events implements RunEventSource {
  private subscribers = new Map<string, Set<(e: Notice) => void>>();
  private closers = new Set<() => void>();
  constructor(private database: Database) {}
  publish(e: Notice) {
    for (const send of this.subscribers.get(e.runId) ?? []) send(e);
  }
  close() {
    for (const end of [...this.closers]) end();
  }
  listen(runId: string, onEvent: (event: Notice) => void, onClose: () => void): () => void {
    const listeners = this.subscribers.get(runId) ?? new Set();
    this.subscribers.set(runId, listeners);
    const listener = (event: Notice) => onEvent(event);
    listeners.add(listener);
    this.closers.add(onClose);
    return () => {
      listeners.delete(listener);
      this.closers.delete(onClose);
      if (!listeners.size) this.subscribers.delete(runId);
    };
  }
  highWater(runId: string): number {
    return this.database.load(runId)?.seq ?? 0;
  }
  page(runId: string, after: number, through: number, limit: number): PersistedEvent[] {
    return this.database.events(runId, after, through, limit);
  }
}
