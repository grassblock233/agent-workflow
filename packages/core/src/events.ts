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

type Subscription = {
  send(event: Notice): void;
  close(): void;
};

export class Events implements RunEventSource {
  private subscribers = new Map<string, Set<Subscription>>();
  constructor(
    private database: Database,
    private log?: (event: string, fields: Record<string, string | number>) => void,
  ) {}
  private report(runId: string, phase: 'send' | 'close') {
    try {
      this.log?.('event.listener_failed', { run: runId, phase });
    } catch {
      // Diagnostics must not interrupt post-commit callbacks or shutdown.
    }
  }
  publish(e: Notice) {
    for (const listener of this.subscribers.get(e.runId) ?? []) {
      try {
        listener.send(e);
      } catch {
        listener.close();
        this.report(e.runId, 'send');
      }
    }
  }
  close() {
    for (const listeners of this.subscribers.values())
      for (const listener of listeners) listener.close();
  }
  listen(runId: string, onEvent: (event: Notice) => void, onClose: () => void): () => void {
    const listeners = this.subscribers.get(runId) ?? new Set<Subscription>();
    this.subscribers.set(runId, listeners);
    const unsubscribe = () => {
      if (!listeners.delete(listener)) return false;
      if (!listeners.size) this.subscribers.delete(runId);
      return true;
    };
    const listener: Subscription = {
      send: onEvent,
      close: () => {
        if (!unsubscribe()) return;
        try {
          onClose();
        } catch {
          this.report(runId, 'close');
        }
      },
    };
    listeners.add(listener);
    return unsubscribe;
  }
  highWater(runId: string): number {
    return this.database.load(runId)?.seq ?? 0;
  }
  page(runId: string, after: number, through: number, limit: number): PersistedEvent[] {
    return this.database.events(runId, after, through, limit);
  }
}
