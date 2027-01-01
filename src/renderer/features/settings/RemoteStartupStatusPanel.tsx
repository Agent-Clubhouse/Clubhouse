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
    <p>Check how {name} started, even if it isn’t connected.</p>
    {loading && <p role="status">Checking {name} startup…</p>}
    {error && <p role="alert">{error}</p>}
    {value && <p role="status">{value.phase === 'awaiting-safe-mode-choice'
      ? 'Last check: ' + name + ' was waiting for a local safe-mode decision. Plugins were paused until that choice.'
      : value.phase === 'ready' ? 'Last check: ' + name + ' had completed startup.' : value.phase === 'blocked' ? 'Last check: ' + name + ' startup was blocked.' : 'Last check: ' + name + ' was starting.'}
      {value.safeMode !== null && (value.safeMode ? ' Safe mode is active.' : ' Safe mode is off.')}</p>}
    <p>Read-only: it won’t answer dialogs, change settings, reconnect or restart. Needs the existing pairing, saved address and its server turned on.</p>
    <Button disabled={loading} onClick={() => reload(value => value + 1)}>Check {name} startup again</Button>
  </div>;
}
