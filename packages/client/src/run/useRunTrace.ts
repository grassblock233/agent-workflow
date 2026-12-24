import { useCallback, useEffect, useRef, useState } from 'react';
import type { Trace } from '@weave/contracts';
import { projects } from '../api/projects';
import { simpleError } from '../projects/logic';
import { loadTraceMore, loadTraceRefresh, type TracePageFetcher } from './runLogic';
import type { TraceQuery } from './types';

/**
 * Fetch project run trace rows in pages. A reset (filter/run change or explicit refresh) starts
 * from the first page; live refresh keys reload the already loaded window so pagination progress
 * and newly appended rows are preserved. Explicit loadMore appends the next server page.
 */
export function useRunTrace(
  projectId: string,
  runId: string,
  query: TraceQuery,
  refreshKey = 0,
  enabled = true,
  allPages = false,
) {
  // While a full scan is running, retain only the latest requested snapshot version.
  const [version, setVersion] = useState(refreshKey);
  const [entries, setEntries] = useState<Trace[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const latestVersion = useRef(refreshKey);
  latestVersion.current = refreshKey;
  const refreshVersion = allPages ? version : refreshKey;
  const pendingRefresh = enabled && allPages && !loading && version !== refreshKey;
  useEffect(() => {
    if (!pendingRefresh) return;
    // Do not restart the timer on each event: a busy run must still make progress.
    const timer = window.setTimeout(() => setVersion(latestVersion.current), 200);
    return () => clearTimeout(timer);
  }, [pendingRefresh]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [reloadToken, bump] = useState(0);
  const entriesRef = useRef<Trace[]>([]);
  const moreRef = useRef(false);
  const cursorRef = useRef(0);
  const requestRef = useRef(0);
  const loadingRef = useRef(false);
  const moreController = useRef<AbortController | null>(null);
  const [activeKey, setActiveKey] = useState('');
  const resetKeyRef = useRef('');
  const aliveRef = useRef(true);
  const queryRef = useRef(query);
  queryRef.current = query;
  const filterKey = JSON.stringify([query.node, query.invocation, query.evidence]);
  const resetKey = JSON.stringify([projectId, runId, filterKey, reloadToken]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) {
      resetKeyRef.current = '';
      setActiveKey('');
      return;
    }
    const isReset = resetKeyRef.current !== resetKey;
    resetKeyRef.current = resetKey;
    const token = ++requestRef.current;
    const controller = new AbortController();
    if (isReset) {
      setActiveKey(resetKey);
      entriesRef.current = [];
      moreRef.current = false;
      cursorRef.current = 0;
      setEntries([]);
      setMore(false);
      setError('');
    }
    setLoadingMore(false);
    loadingRef.current = true;
    setLoading(true);
    setError('');
    const latestQuery = queryRef.current;
    const fetchPage: TracePageFetcher = (after, limit, signal) =>
      projects.trace(
        projectId,
        runId,
        {
          ...(latestQuery.node ? { node: latestQuery.node } : {}),
          ...(latestQuery.invocation ? { invocation: latestQuery.invocation } : {}),
          ...(latestQuery.evidence ? { evidence: latestQuery.evidence } : {}),
          after,
          limit,
        },
        signal,
      );
    const loaded = isReset ? 0 : entriesRef.current.length;
    const wasComplete = isReset ? false : !moreRef.current;
    void (async () => {
      try {
        const slice = await loadTraceRefresh(fetchPage, loaded, allPages || wasComplete, controller.signal);
        if (!aliveRef.current || token !== requestRef.current) return;
        entriesRef.current = slice.entries;
        moreRef.current = slice.more;
        cursorRef.current = slice.next;
        setEntries(slice.entries);
        setMore(slice.more);
        setError('');
      } catch (failure) {
        if (!aliveRef.current || token !== requestRef.current || controller.signal.aborted) return;
        setError(simpleError(failure, '无法读取调用记录，请重试。'));
      } finally {
        if (aliveRef.current && token === requestRef.current) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    })();
    return () => {
      controller.abort();
      moreController.current?.abort();
      moreController.current = null;
      requestRef.current++;
    };
    // filterKey encodes the three filter fields; refreshKey refreshes the loaded window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, runId, resetKey, refreshVersion, enabled, allPages]);

  const loadMore = useCallback(async () => {
    if (!enabled || resetKey !== resetKeyRef.current || loadingRef.current || moreController.current || !moreRef.current) return;
    const token = ++requestRef.current;
    const controller = new AbortController();
    moreController.current = controller;
    setLoadingMore(true);
    setError('');
    const latestQuery = queryRef.current;
    const fetchPage: TracePageFetcher = (after, limit, signal) =>
      projects.trace(
        projectId,
        runId,
        {
          ...(latestQuery.node ? { node: latestQuery.node } : {}),
          ...(latestQuery.invocation ? { invocation: latestQuery.invocation } : {}),
          ...(latestQuery.evidence ? { evidence: latestQuery.evidence } : {}),
          after,
          limit,
        },
        signal,
      );
    try {
      const slice = await loadTraceMore(fetchPage, {
        entries: entriesRef.current,
        next: cursorRef.current,
      }, controller.signal);
      if (!aliveRef.current || token !== requestRef.current) return;
      entriesRef.current = slice.entries;
      moreRef.current = slice.more;
      cursorRef.current = slice.next;
      setEntries(slice.entries);
      setMore(slice.more);
    } catch (failure) {
      if (!aliveRef.current || token !== requestRef.current) return;
      setError(simpleError(failure, '无法读取更多调用记录，请重试。'));
    } finally {
      if (moreController.current === controller) {
        moreController.current = null;
        if (aliveRef.current) setLoadingMore(false);
      }
    }
  }, [projectId, runId, resetKey, enabled]);

  const reload = useCallback(() => bump((token) => token + 1), []);
  const current = enabled && activeKey === resetKey;
  return {
    entries: current ? entries : [],
    more: current && more,
    loading: enabled && (!current || loading),
    loadingMore: current && loadingMore,
    error: current ? error : '',
    loadMore,
    reload,
  };
}
