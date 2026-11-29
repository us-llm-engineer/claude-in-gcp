import { useCallback, useEffect, useState } from "react";
import { errorMessage } from "./api";

/** The current time in ms, refreshed on an interval, for relative timestamps. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export interface Loader<T> {
  data: T | null;
  setData: (next: T) => void;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Runs `load` whenever `deps` change or `reload` is called. A failed reload keeps the previous data
 * and shows the error, so a live view does not blank out on a transient failure.
 */
export function useLoader<T>(load: () => Promise<T>, deps: readonly unknown[]): Loader<T> {
  const [data, setDataState] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    load().then(
      (value) => {
        if (!alive) return;
        setDataState(value);
        setError(null);
        setLoading(false);
      },
      (err: unknown) => {
        if (!alive) return;
        setError(errorMessage(err));
        setLoading(false);
      },
    );
    return () => {
      alive = false;
    };
    // The caller owns the dependency list; `load` is intentionally not a dependency.
  }, [...deps, tick]);

  const setData = useCallback((next: T) => setDataState(next), []);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  return { data, setData, error, loading, reload };
}
