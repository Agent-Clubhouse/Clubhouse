import { useEffect, useState } from 'react';
import type { StartupStatus } from '../../../shared/startup-status';
import { Button } from '../../components/Button';

export function SelectedStartup({ fingerprint, name }: { fingerprint: string; name: string }) {
  const [value, setValue] = useState<StartupStatus | null>(null), [error, setError] = useState(false);
  const [refresh, reload] = useState(0), [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    setValue(null); setError(false); setBusy(true);
    window.clubhouse.annexClient.startupStatus(fingerprint).then(result => { if (current) setValue(result); }, () => { if (current) setError(true); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [fingerprint, refresh]);
  return <div>
    <p>Read-only check of {name}, including while its normal connection is unavailable.</p>
    {busy && <p role="status">Checking {name} startup…</p>}
    {error && <p role="alert">Startup status from {name} was not confirmed. It may be offline, need pairing, have a different saved address, or need a newer Clubhouse.</p>}
    {value && <p role="status">{value.phase === 'awaiting-safe-mode-choice'
      ? 'Last check: ' + name + ' was waiting for a local safe-mode decision. Plugins were paused until that choice.'
      : value.phase === 'ready' ? 'Last check: ' + name + ' had completed startup.' : value.phase === 'blocked' ? 'Last check: ' + name + ' startup was blocked.' : 'Last check: ' + name + ' was starting.'}
      {value.safeMode !== null && (value.safeMode ? ' Safe mode is active.' : ' Safe mode is off.')}</p>}
    <p>This check does not answer the local dialog, change settings, reconnect controls or restart the computer. Recovery status requires its previously enabled server, saved address and existing pairing.</p>
    <Button disabled={busy} onClick={() => reload(value => value + 1)}>Check {name} startup again</Button>
  </div>;
}
