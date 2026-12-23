import { useState } from 'react';
import { Button } from '../../components/Button';
import { useRemoteRead } from '../../hooks/useRemoteRead';

export function SelectedStartup({ fingerprint, name }: { fingerprint: string; name: string }) {
  const [attempt, reload] = useState(0);
  // The startup check has a way of its own to reach the computer, so it is made without a connection too.
  const { value, error, loading } = useRemoteRead({ fingerprint, connected: true, generation: attempt },
    () => window.clubhouse.annexClient.startupStatus(fingerprint),
    `Startup status from ${name} was not confirmed. It may be offline, need pairing, have a different saved address, or need a newer Clubhouse.`);
  return <div>
    <p>Read-only check of {name}, including while its normal connection is unavailable.</p>
    {loading && <p role="status">Checking {name} startup…</p>}
    {error && <p role="alert">{error}</p>}
    {value && <p role="status">{value.phase === 'awaiting-safe-mode-choice'
      ? 'Last check: ' + name + ' was waiting for a local safe-mode decision. Plugins were paused until that choice.'
      : value.phase === 'ready' ? 'Last check: ' + name + ' had completed startup.' : value.phase === 'blocked' ? 'Last check: ' + name + ' startup was blocked.' : 'Last check: ' + name + ' was starting.'}
      {value.safeMode !== null && (value.safeMode ? ' Safe mode is active.' : ' Safe mode is off.')}</p>}
    <p>This check does not answer the local dialog, change settings, reconnect controls or restart the computer. Recovery status requires its previously enabled server, saved address and existing pairing.</p>
    <Button disabled={loading} onClick={() => reload(value => value + 1)}>Check {name} startup again</Button>
  </div>;
}
