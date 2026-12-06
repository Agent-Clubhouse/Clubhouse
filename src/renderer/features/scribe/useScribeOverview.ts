import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScribeOverview } from '../../../shared/scribe-ui';
import { ipcErrorMessage } from '../../utils/ipc-error';

let pendingScribeFocus = false;
const focusListeners = new Set<() => void>();

/** Request scrolling to the Scribe section once Settings > Dispatcher opens. */
export function requestScribeSettingsFocus(): void {
  pendingScribeFocus = true;
  for (const listener of focusListeners) listener();
}

/** Consume any pending focus request inside the Settings > Dispatcher Scribe section. */
export function useScribeSettingsFocus(onFocus: () => void): void {
  useEffect(() => {
    if (pendingScribeFocus) {
      pendingScribeFocus = false;
      onFocus();
    }
    const listener = () => {
      pendingScribeFocus = false;
      onFocus();
    };
    focusListeners.add(listener);
    return () => {
      focusListeners.delete(listener);
    };
  }, [onFocus]);
}

/**
 * Loads Scribe overview from main and stays in sync on `scribe:changed` broadcasts.
 *
 * Uses `attemptRef` sequencing and an unmount guard so an older in-flight read
 * can never overwrite a newer read/mutation or update state after unmount.
 */
export function useScribeOverview(): {
  overview: ScribeOverview | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  setOverview: (next: ScribeOverview) => void;
} {
  const [overview, setOverviewState] = useState<ScribeOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const attemptRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setOverview = useCallback((next: ScribeOverview) => {
    attemptRef.current += 1;
    if (!mountedRef.current) return;
    setOverviewState(next);
    setError(null);
    setLoading(false);
  }, []);

  const reload = useCallback(async () => {
    const attempt = ++attemptRef.current;
    try {
      const next = await window.clubhouse.scribe.getOverview();
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      setOverviewState(next);
      setError(null);
    } catch (err) {
      // telemetry-exempt: background Scribe overview read; surfaced inline with a Retry control
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      setError(ipcErrorMessage(err));
    } finally {
      if (mountedRef.current && attempt === attemptRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void reload();
    const unsub = window.clubhouse.scribe.onChanged(() => {
      void reload();
    });
    return () => {
      unsub();
    };
  }, [reload]);

  return { overview, loading, error, reload, setOverview };
}
