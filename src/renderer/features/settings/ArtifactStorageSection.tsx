import { useEffect, useState } from 'react';
import { textRole } from '../../components/typography';
import { readThen } from '../../hooks/useRead';
import { useBusy } from '../../hooks/useSaving';
import type { AgentArtifactStorageRow } from '../../../shared/agent-artifact-types';
import { Button } from '../../components/Button';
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
    <p className={textRole.caption}>Saved data is shared across versions. Clear closes open views and removes data, comments and unsent drafts on this computer. Delete snapshots also removes all published versions.</p>
    {failure && <p role="alert">{failure}</p>}
    {!rows.length && <p className={textRole.compact}>No stored artifacts.</p>}
    <ul>{rows.map(row => <li key={row.artifactId} className={`py-2 ${textRole.compact}`}>
      <span>{row.agentId} / {row.artifactId}</span>
      <p>Data: {row.dataBytes} bytes · Snapshots: {row.snapshotBytes} bytes · Comments: {row.commentBytes} bytes{row.draftBytes !== undefined && <> · Drafts: {row.draftBytes} bytes</>}</p>
      <div className="flex flex-wrap gap-1.5 mt-1">
        <Button kind="danger" disabled={busy} onClick={() => setPending({ id: row.artifactId, snapshots: false })}>Clear</Button>
        <Button kind="danger" disabled={busy} onClick={() => setPending({ id: row.artifactId, snapshots: true })}>Delete snapshots</Button>
      </div>
    </li>)}</ul>
    {pending && <div role="dialog" aria-label="Confirm artifact storage removal" className={`p-3 border border-surface-1 ${textRole.body}`}>
      <p>Artifact: <code>{pending.id}</code></p>
      <p>{pending.snapshots ? 'Delete all snapshots, saved data, comments and unsent drafts for this artifact?' : 'Clear saved data, comments and unsent drafts for this artifact?'}</p>
      <div className="flex flex-wrap gap-1.5 mt-2">
        <Button kind="danger-solid" disabled={busy} onClick={() => void confirm()}>{busy ? 'Removing…' : 'Confirm removal'}</Button>
        <Button disabled={busy} onClick={() => setPending(null)}>Cancel</Button>
      </div>
    </div>}
  </SettingsSection>;
}
