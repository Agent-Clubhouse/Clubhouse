import { useState } from 'react';
import { errorText } from '../../shared/error-text';
import { reportChromeActionFailed, type ChromeAction } from '../chrome/telemetry';
import { ipcErrorMessage } from '../utils/ipc-error';

/** Something the user started: whether it is running, and why the last one failed. */
export function useBusy() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Runs `work`; true when it worked. A failure shows what `said` makes of it, which also reports it where that is wanted. */
  const run = async (work: () => Promise<unknown>, said: (err: unknown) => string = errorText): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (err) {
      // telemetry-exempt: shown to the user; `said` reports the failures that count.
      setError(said(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

/** A save of the user's: whether one is running, and why the last one failed. */
export function useSaving() {
  const { busy: saving, error, run: attempt } = useBusy();
  /** Runs `write`; true when it worked. A failure is reported as `action` and shown as `failed` with the reason after it. */
  const run = (action: ChromeAction, failed: string, write: () => Promise<unknown>) => attempt(write, (err) => {
    reportChromeActionFailed(action, err);
    return `${failed} ${ipcErrorMessage(err)}`;
  });
  return { saving, error, run };
}
