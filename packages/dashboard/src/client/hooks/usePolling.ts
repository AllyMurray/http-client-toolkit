import { useState, useEffect, useCallback, useRef } from 'react';

export function usePolling<T>(
  fetcher: () => Promise<T>,
  intervalMs: number,
  enabled: boolean = true,
): {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  refresh: () => void;
} {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const sequence = useRef(0);
  const applied = useRef(0);

  const fetchData = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const result = await fetcher();
      if (request > applied.current) {
        applied.current = request;
        setData(result);
        setError(undefined);
        setLoading(false);
      }
    } catch (err) {
      if (request > applied.current) {
        applied.current = request;
        setError(err instanceof Error ? err.message : 'Unknown error');
        setLoading(false);
      }
    }
  }, [fetcher]);

  useEffect(() => {
    setData(undefined);
    setError(undefined);
    setLoading(enabled);
    if (!enabled) return;

    fetchData();
    const id = setInterval(fetchData, intervalMs);

    return () => {
      applied.current = sequence.current;
      clearInterval(id);
    };
  }, [fetchData, intervalMs, enabled]);

  return { data, error, loading, refresh: fetchData };
}
