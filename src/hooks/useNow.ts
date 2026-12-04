import { useEffect, useState } from 'react';

/**
 * Current time in ms, refreshed on an interval. Use this instead of calling
 * `Date.now()` during render (impure) — e.g. to turn an ETA duration into a
 * wall-clock arrival time.
 */
export function useNow(intervalMs = 15000): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);

  return now;
}
