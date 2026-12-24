import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { prefix } from '../api/index';
import { projects } from '../api/projects';
import { createFragmentStore, type Fragment } from '../conversation/discussionRows';
import { simpleError } from '../projects/logic';
import { RUN_POLL_MS, RUN_STREAM_EVENTS, reconnectDelay, runStreamPath } from './runLogic';
import type { RunSnapshot } from './types';
import { monitorProgress, QUIET_MS } from './diagnostics';

const TERMINAL = ['completed', 'failed', 'cancelled', 'blocked'];

/**
 * Project run snapshot keyed by run identity.
 *
 * `enabled: false` keeps the hook idle (no workflow run selected). `live: false` forces a
 * one-shot read for read-only snapshots. A local run is streamed only while it is non-terminal:
 * once it reaches a terminal status (even when the server still marks it `live: true`) the SSE
 * source is closed and polling stops, leaving the last snapshot and process readable.
 */
export function useRunSnapshot(
  projectId: string,
  runId: string | undefined,
  options: { enabled?: boolean; live?: boolean; refreshKey?: number } = {},
) {
  const enabled = options.enabled !== false && !!runId;
  const allowLive = options.live !== false;
  const externalRefresh = options.refreshKey ?? 0;
  const [view, setView] = useState<RunSnapshot>();
  const [online, setOnline] = useState(false);
  const [notice, notify] = useState('');
  const [loadingError, setLoadingError] = useState('');
  const fragments = useMemo(createFragmentStore, [projectId, runId, enabled]);
  const [refreshToken, bump] = useState(0);
  const viewRef = useRef<RunSnapshot | undefined>(undefined);
  viewRef.current = view;
  const refresh = useCallback(() => bump((value) => value + 1), []);
  const lastProgress = useRef(0);
  const [quiet, setQuiet] = useState(false);
  const watching = enabled && allowLive && view?.id === runId && monitorProgress(view);
  useEffect(() => {
    setQuiet(false);
    if (!watching) return;
    lastProgress.current = Date.now();
    const timer = window.setInterval(() => {
      setQuiet(Date.now() - lastProgress.current >= QUIET_MS);
    }, RUN_POLL_MS);
    return () => clearInterval(timer);
  }, [watching, projectId, runId, view?.version, view?.lastEventSeq]);

  useEffect(() => {
    if (!enabled || !runId) return;
    setView(undefined);
    setOnline(false);
    notify('');
    setLoadingError('');
  }, [projectId, runId, enabled]);

  useEffect(() => {
    if (!enabled || !runId) {
      setView(undefined);
      setOnline(false);
      setLoadingError('');
      return;
    }
    const id = runId;
    let removed = false;
    let source: EventSource | undefined;
    let retryTimer = 0;
    let debounce = 0;
    let pollTimer = 0;
    let fragmentTimer = 0;
    let pending: [string, Fragment][] = [];

    function publishFragments() {
      fragmentTimer = 0;
      const batch = pending;
      pending = [];
      fragments.publish(batch);
    }
    let requestSeq = 0;
    let streamAttempt = 0;
    let loadAttempt = 0;
    let lastEventSeq = 0;
    let liveRun = false;
    let pollBusy = false;

    function closeSource() {
      if (source) {
        const current = source;
        source = undefined;
        current.close();
      }
      setOnline(false);
    }

    function retryLoad() {
      if (removed) return;
      clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => void load(), reconnectDelay(++loadAttempt));
    }

    function handleEvent(next: EventSource, name: string, event: Event) {
      if (removed || source !== next) return;
      if (name === 'snapshot.required') {
        closeSource();
        void load();
        return;
      }
      if (name === 'stream.gap') {
        clearTimeout(fragmentTimer);
        fragmentTimer = 0;
        pending = [];
        fragments.clear();
        notify('部分实时内容未能显示，请以最终结果为准。');
        return;
      }
      if (name === 'stream.delta') {
        try {
          const data = JSON.parse((event as MessageEvent).data) as {
            payload?: { invocationId?: string; payload?: Partial<Fragment> & { type?: string } };
          };
          const invocationId = data.payload?.invocationId;
          const part = data.payload?.payload;
          if (invocationId && part?.requestId && typeof part.text === 'string' && part.text) {
            const { requestId, nodeInvocationId, role, text, type } = part;
            const fragment: Fragment = { requestId, nodeInvocationId, instance: part.instance, role, text: '' };
            if (type === 'text') Object.assign(fragment, { text, publicSpeaker: part.publicSpeaker });
            else if (type === 'reasoning') fragment.reasoning = text;
            else if (type === 'reasoning-summary') fragment.summary = text;
            else return;
            pending.push([invocationId, fragment]);
            lastProgress.current = Date.now();
            setQuiet(false);
            if (!fragmentTimer) fragmentTimer = window.setTimeout(publishFragments, 64);
          }
        } catch {
          // Ignore a malformed live fragment; the final trace still has the complete reply.
        }
        return;
      }
      if (name === 'delivery.changed' || name === 'workspace.policy') {
        void load();
        return;
      }
      const seq = Number((event as MessageEvent).lastEventId);
      if (!Number.isFinite(seq) || seq <= lastEventSeq) return;
      lastProgress.current = Date.now();
      setQuiet(false);
      lastEventSeq = seq;
      if (debounce) return;
      debounce = window.setTimeout(() => {
        debounce = 0;
        void load();
      }, 80);
    }

    function openStream(after: number) {
      if (removed || typeof EventSource === 'undefined') return;
      lastEventSeq = after;
      const next = new EventSource(prefix + runStreamPath(id, after));
      source = next;
      next.onopen = () => {
        if (removed || source !== next) return;
        streamAttempt = 0;
        loadAttempt = 0;
        setOnline(true);
        notify((current) => (current.startsWith('实时连接中断') ? '' : current));
      };
      next.onerror = () => {
        if (removed || source !== next) return;
        next.close();
        if (source === next) source = undefined;
        setOnline(false);
        notify('实时连接中断，正在重新连接…');
        streamAttempt += 1;
        clearTimeout(retryTimer);
        retryTimer = window.setTimeout(() => void load(), reconnectDelay(streamAttempt));
      };
      for (const name of RUN_STREAM_EVENTS) {
        next.addEventListener(name, (event) => handleEvent(next, name, event));
      }
    }

    async function load() {
      const current = ++requestSeq;
      try {
        const snap = await projects.run(projectId, id);
        if (removed || current !== requestSeq) return;
        const terminal = TERMINAL.includes(snap.status);
        const isLive = allowLive && snap.live === true && !terminal;
        liveRun = isLive;
        loadAttempt = 0;
        setView((old) => (old && old.version >= snap.version && old.live === snap.live ? old : snap));
        setLoadingError('');
        if (!isLive || terminal) {
          clearTimeout(fragmentTimer);
          fragmentTimer = 0;
          pending = [];
          fragments.clear();
          closeSource();
          return;
        }
        if (!source) {
          // A fresh stream always resumes from the latest snapshot sequence (including server
          // restarts where the previous sequence may no longer exist).
          lastEventSeq = snap.lastEventSeq;
          openStream(lastEventSeq);
        } else {
          if (snap.lastEventSeq > lastEventSeq) lastEventSeq = snap.lastEventSeq;
          if (source.readyState === EventSource.OPEN) setOnline(true);
        }
      } catch (error) {
        if (removed || current !== requestSeq) return;
        setLoadingError(simpleError(error, '无法读取运行快照，请重试。'));
        if (!source) retryLoad();
      }
    }

    void load();
    pollTimer = window.setInterval(() => {
      if (removed || !liveRun || pollBusy) return;
      const status = viewRef.current?.status;
      if (status && TERMINAL.includes(status)) {
        liveRun = false;
        closeSource();
        return;
      }
      pollBusy = true;
      void load().finally(() => {
        pollBusy = false;
      });
    }, RUN_POLL_MS);

    return () => {
      removed = true;
      clearTimeout(retryTimer);
      clearTimeout(debounce);
      clearTimeout(fragmentTimer);
      clearInterval(pollTimer);
      source?.close();
      source = undefined;
    };
    // refreshToken intentionally re-runs the loader to reconnect from a fresh snapshot.
  }, [projectId, runId, refreshToken, externalRefresh, enabled, allowLive, fragments]);

  return { view, online, notice, notify, loadingError, fragments, refresh, quiet: watching && quiet };
}
