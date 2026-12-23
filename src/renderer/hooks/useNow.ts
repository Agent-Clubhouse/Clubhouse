import { useEffect, useState } from 'react';

/**
 * The time, read again every `everyMs` while `active`, for elapsed and relative times. It
 * also starts over when `since` changes. View-only: never polls the host or keeps a hidden view alive.
 */
export function useNow(active: boolean, everyMs = 30_000, since?: unknown): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [active, everyMs, since]);
  return now;
}
