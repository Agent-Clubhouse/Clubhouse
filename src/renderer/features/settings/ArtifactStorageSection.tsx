import { useEffect, useState } from 'react';
import type { AgentArtifactStorageRow } from '../../../shared/agent-artifact-types';
import { SettingsSection } from './SettingsLayout';

/** Retention is a local human action; never exposed by artifact guest data or MCP. */
export function ArtifactStorageSection() {
  const api = window.clubhouse.agentArtifact;
  const [rows, setRows] = useState<AgentArtifactStorageRow[]>([]);
  const [pending, setPending] = useState<{ id: string; snapshots: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  useEffect(() => {
    let active = true;
    void api.storage().then(value => { if (active) setRows(value); }, () => { if (active) setFailure('Artifact storage is unavailable.'); });
    return () => { active = false; };
  }, [api]);
  const confirm = async () => {
    if (!pending || busy) return;
    setBusy(true); setFailure('');
    try {
      if (pending.snapshots) await api.deleteSnapshots(pending.id);
      else await api.clear(pending.id);
      setRows(await api.storage()); setPending(null);
    } catch {
      // telemetry-exempt: bounded UI failure; no private artifact identity or data is logged.
      setFailure('Unable to update artifact storage. Refresh and try again.');
    } finally { setBusy(false); }
  };
  return <SettingsSection title="Artifact storage">
    <p className="text-xs text-ctp-subtext0">Saved data is shared across artifact versions. Clear removes data and comments, and closes open views. Delete snapshots also removes all published versions.</p>
    {failure && <p role="alert">{failure}</p>}
    {!rows.length && <p className="text-xs">No stored artifacts.</p>}
    <ul>{rows.map(row => <li key={row.artifactId} className="py-2 text-xs">
      <span>{row.agentId} / {row.artifactId}</span>
      <p>Data: {row.dataBytes} bytes · Snapshots: {row.snapshotBytes} bytes · Comments: {row.commentBytes} bytes</p>
      <button type="button" disabled={busy} onClick={() => setPending({ id: row.artifactId, snapshots: false })}>Clear</button>{' '}
      <button type="button" disabled={busy} onClick={() => setPending({ id: row.artifactId, snapshots: true })}>Delete snapshots</button>
    </li>)}</ul>
    {pending && <div role="dialog" aria-label="Confirm artifact storage removal" className="p-3 border border-surface-1 text-sm">
      <p>Artifact: <code>{pending.id}</code></p>
      <p>{pending.snapshots ? 'Delete every snapshot, saved value and comment for this artifact?' : 'Clear every saved value and comment for this artifact?'}</p>
      <button type="button" disabled={busy} onClick={() => void confirm()}>{busy ? 'Removing…' : 'Confirm removal'}</button>{' '}
      <button type="button" disabled={busy} onClick={() => setPending(null)}>Cancel</button>
    </div>}
  </SettingsSection>;
}
