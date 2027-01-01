import { useEffect, useState } from 'react';
import { textRole } from '../../components/typography';
import { readThen } from '../../hooks/useRead';
import { useBusy } from '../../hooks/useSaving';
import type { AgentArtifactMetadata, AgentArtifactStorageRow } from '../../../shared/agent-artifact-types';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { Button } from '../../components/Button';
import { SettingsPage, SettingsSection, settingsMeasure } from './SettingsLayout';

/** A saved size as a person reads it; exact byte counts don't help decide what to remove. */
export function storedSize(bytes: number): string {
  if (bytes <= 0) return 'None';
  if (bytes < 1024) return 'Under 1 KB';
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1023.5 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value < 10 ? Number(value.toFixed(1)) : Math.round(value)} ${units[unit]}`;
}

export function ArtifactStorageSettingsView() {
  return (
    <SettingsPage title="Artifact storage" description="What artifacts have saved on this computer.">
      <ArtifactStorageSection />
    </SettingsPage>
  );
}

/** Retention is a local human action; never exposed by artifact guest data or MCP. */
export function ArtifactStorageSection() {
  const api = window.clubhouse.agentArtifact;
  const projects = useProjectStore((s) => s.projects);
  const agents = useAgentStore((s) => s.agents);
  const [rows, setRows] = useState<AgentArtifactStorageRow[]>([]);
  const [titles, setTitles] = useState<AgentArtifactMetadata[]>([]);
  const [pending, setPending] = useState<{ id: string; snapshots: boolean } | null>(null);
  const { busy, error: failure, setError: setFailure, run } = useBusy();
  useEffect(() => readThen(() => api.storage(), setRows, () => setFailure('Artifact storage is unavailable.')), [api]);
  // Names are a convenience: without them each row still lists its IDs under Details.
  useEffect(() => readThen(() => api.list(), setTitles, () => setTitles([])), [api]);
  const titleOf = (id: string) => titles.find((item) => item.artifactId === id)?.title || 'Untitled artifact';
  const ownerOf = (row: AgentArtifactStorageRow) => [
    row.projectId === DISPATCHER_PROJECT_ID ? 'Dispatcher' : projects.find((item) => item.id === row.projectId)?.name,
    agents[row.agentId]?.name,
  ].filter(Boolean).join(' · ') || 'Project and agent not loaded';
  const confirm = async () => {
    if (!pending || busy) return;
    await run(async () => {
      if (pending.snapshots) await api.deleteSnapshots(pending.id);
      else await api.clear(pending.id);
      setRows(await api.storage()); setPending(null);
      // Bounded: no private artifact identity or data is shown or logged.
    }, () => 'Unable to update artifact storage. Refresh and try again.');
  };
  return <SettingsSection title="Stored artifacts">
    <div className={`${textRole.control} ${settingsMeasure} space-y-1 rounded-md border border-surface-1 bg-surface-0/40 px-3 py-2`}>
      <p><strong>Clear data</strong> closes open views and removes saved data, comments and unsent drafts. Published versions stay.</p>
      <p><strong>Delete snapshots</strong> does that and also removes every published version. Neither can be undone.</p>
    </div>
    {failure && <p role="alert">{failure}</p>}
    {!rows.length && <p className={textRole.compact}>No stored artifacts.</p>}
    <ul>{rows.map(row => <li key={row.artifactId} className={`py-3 border-b border-surface-0 ${textRole.compact}`}>
      <p className={textRole.body}>{titleOf(row.artifactId)}</p>
      <p className={textRole.help}>{ownerOf(row)}</p>
      <dl className="my-1.5 flex flex-wrap gap-x-5 gap-y-1" data-testid="artifact-sizes">
        {([['Saved data', row.dataBytes], ['Published versions', row.snapshotBytes], ['Comments', row.commentBytes], ['Drafts', row.draftBytes]] as const)
          .map(([label, bytes]) => bytes !== undefined && (
            <div key={label} className="flex items-baseline gap-1.5">
              <dt className="text-ctp-subtext0">{label}</dt>
              <dd className={`${textRole.emphasis} text-ctp-text`}>{storedSize(bytes)}</dd>
            </div>
          ))}
      </dl>
      <details className={textRole.help}>
        <summary>Details</summary>
        <p className="font-mono break-all">Artifact {row.artifactId} · Agent {row.agentId} · Project {row.projectId}</p>
      </details>
      <div className="flex flex-wrap items-center justify-between gap-2 mt-2.5">
        <Button disabled={busy} onClick={() => setPending({ id: row.artifactId, snapshots: false })}>Clear data</Button>
        <Button kind="danger" disabled={busy} onClick={() => setPending({ id: row.artifactId, snapshots: true })}>Delete snapshots</Button>
      </div>
    </li>)}</ul>
    {pending && <div role="dialog" aria-label="Confirm artifact storage removal" className={`mt-3 p-3 border border-surface-1 rounded-md ${textRole.body}`}>
      <p><strong>{titleOf(pending.id)}</strong></p>
      <p>{pending.snapshots
        ? 'Delete every published version: all snapshots, saved data, comments and unsent drafts? This can’t be undone.'
        : 'Clear saved data, comments and unsent drafts? Published versions stay. This can’t be undone.'}</p>
      <details className={textRole.help}><summary>Details</summary><p className="font-mono break-all">Artifact {pending.id}</p></details>
      <div className="flex flex-wrap gap-1.5 mt-2">
        <Button kind="danger-solid" disabled={busy} onClick={() => void confirm()}>{busy ? 'Removing…' : pending.snapshots ? 'Delete everything' : 'Clear data'}</Button>
        <Button disabled={busy} onClick={() => setPending(null)}>Cancel</Button>
      </div>
    </div>}
  </SettingsSection>;
}
