import { useCallback, useEffect, useState } from 'react';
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

/** Loads Scribe overview from main and stays in sync on `scribe:changed` broadcasts. */
export function useScribeOverview(): {
  overview: ScribeOverview | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  setOverview: (next: ScribeOverview) => void;
} {
  const [overview, setOverview] = useState<ScribeOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const next = await window.clubhouse.scribe.getOverview();
      setOverview(next);
      setError(null);
    } catch (err) {
      // telemetry-exempt: background Scribe overview read; surfaced inline with a Retry control
      setError(ipcErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const next = await window.clubhouse.scribe.getOverview();
        if (alive) {
          setOverview(next);
          setError(null);
        }
      } catch (err) {
        // telemetry-exempt: background Scribe overview read on mount/broadcast; surfaced inline with Retry
        if (alive) setError(ipcErrorMessage(err));
      } finally {
        if (alive) setLoading(false);
      }
    };
    void load();
    const unsub = window.clubhouse.scribe.onChanged(() => {
      void load();
    });
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  return { overview, loading, error, reload, setOverview };
}
