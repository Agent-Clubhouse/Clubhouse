import { useEffect, useState } from 'react';
import { textRole } from '../../components/typography';
import { readThen } from '../../hooks/useRead';
import { useBusy } from '../../hooks/useSaving';
import type { AgentArtifactStorageRow } from '../../../shared/agent-artifact-types';
import { SettingsSection } from './SettingsLayout';

/** Retention is a local human action; never exposed by artifact guest data or MCP. */
export function ArtifactStorageSection() {
  const api = window.clubhouse.agentArtifact;
  const [rows, setRows] = useState<AgentArtifactStorageRow[]>([]);
  const [pending, setPending] = useState<{ id: string; snapshots: boolean } | null>(null);
  const { busy, error: failure, setError: setFailure, run } = useBusy();
  useEffect(() => readThen(() => api.storage(), setRows, () => setFailure('Artifact storage is unavailable.')), [api]);
  const confirm = async () => {
    if (!pending || busy) return;
    await run(async () => {
      if (pending.snapshots) await api.deleteSnapshots(pending.id);
      else await api.clear(pending.id);
      setRows(await api.storage()); setPending(null);
      // Bounded: no private artifact identity or data is shown or logged.
    }, () => 'Unable to update artifact storage. Refresh and try again.');
  };
  return <SettingsSection title="Artifact storage">
    <p className={textRole.caption}>Saved data is shared across artifact versions. Clear removes data and comments, and closes open views. Delete snapshots also removes all published versions.</p>
    {failure && <p role="alert">{failure}</p>}
    {!rows.length && <p className={textRole.compact}>No stored artifacts.</p>}
    <ul>{rows.map(row => <li key={row.artifactId} className={`py-2 ${textRole.compact}`}>
      <span>{row.agentId} / {row.artifactId}</span>
      <p>Data: {row.dataBytes} bytes · Snapshots: {row.snapshotBytes} bytes · Comments: {row.commentBytes} bytes</p>
      <button type="button" disabled={busy} onClick={() => setPending({ id: row.artifactId, snapshots: false })}>Clear</button>{' '}
      <button type="button" disabled={busy} onClick={() => setPending({ id: row.artifactId, snapshots: true })}>Delete snapshots</button>
    </li>)}</ul>
    {pending && <div role="dialog" aria-label="Confirm artifact storage removal" className={`p-3 border border-surface-1 ${textRole.body}`}>
      <p>Artifact: <code>{pending.id}</code></p>
      <p>{pending.snapshots ? 'Delete every snapshot, saved value and comment for this artifact?' : 'Clear every saved value and comment for this artifact?'}</p>
      <button type="button" disabled={busy} onClick={() => void confirm()}>{busy ? 'Removing…' : 'Confirm removal'}</button>{' '}
      <button type="button" disabled={busy} onClick={() => setPending(null)}>Cancel</button>
    </div>}
  </SettingsSection>;
}
