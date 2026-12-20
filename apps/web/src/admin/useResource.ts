import { useCallback, useEffect, useRef, useState } from 'react';
import { adminErrorMessage } from '../lib/adminApi';

export interface Resource<T> {
  data: T | null;
  error: string;
  loading: boolean;
  refreshing: boolean;
  updatedAt: number;
  reload: () => Promise<void>;
}

/**
 * Load a value and optionally poll it. Keeps the previous data visible during
 * a refresh; a failed refresh surfaces `error` without discarding what the
 * page already shows.
 */
export function useResource<T>(
  loader: () => Promise<T>,
  deps: unknown[],
  intervalMs?: number,
  auto = true,
): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const hasDataRef = useRef(false);
  const requestRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const run = useCallback(async (isRefresh: boolean): Promise<void> => {
    const requestId = ++requestRef.current;
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const value = await loaderRef.current();
      if (!mountedRef.current || requestId !== requestRef.current) return;
      hasDataRef.current = true;
      setData(value);
      setError('');
      setUpdatedAt(Date.now());
    } catch (cause) {
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setError(adminErrorMessage(cause, '加载失败，请稍后重试'));
    } finally {
      if (mountedRef.current && requestId === requestRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  // Reset and load whenever the dependencies change.
  useEffect(() => {
    hasDataRef.current = false;
    setData(null);
    setError('');
    setUpdatedAt(0);
    void run(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    if (!intervalMs || !auto) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void run(true);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, auto, run, ...deps]);

  const reload = useCallback(async () => {
    await run(hasDataRef.current);
  }, [run]);

  return { data, error, loading, refreshing, updatedAt, reload };
}
