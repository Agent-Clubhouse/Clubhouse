import { useState } from 'react';
import { reportChromeActionFailed, type ChromeAction } from '../chrome/telemetry';
import { ipcErrorMessage } from '../utils/ipc-error';

/** A save of the user's: whether one is running, and why the last one failed. */
export function useSaving() {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Runs `write`; true when it worked. A failure is reported as `action` and shown as `failed` with the reason after it. */
  const run = async (action: ChromeAction, failed: string, write: () => Promise<unknown>): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      await write();
      return true;
    } catch (err) {
      reportChromeActionFailed(action, err);
      setError(`${failed} ${ipcErrorMessage(err)}`);
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { saving, error, run };
}
