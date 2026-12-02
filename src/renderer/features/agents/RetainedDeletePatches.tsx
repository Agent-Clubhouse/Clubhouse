import { useEffect, useRef, useState } from 'react';
import type { DeletePatchArtifactRef } from '../../../shared/delete-patch-command';
import type { LocalDeletePatchEntry } from '../../../shared/delete-patch-recovery';
import { downloadRetainedDeletePatch, retainedDeletePatchFilename, validateLocalDeletePatches, type RetainedPatchReadPort } from './retained-delete-patch-transfer';
export interface RetainedDeletePatchPort extends RetainedPatchReadPort {
  list(): Promise<LocalDeletePatchEntry[]>;
  /** Existing host-human/controller Save adapter, supplied only at the allocated integration seam. */
  save(bytes: Uint8Array, suggestedName: string, reference: DeletePatchArtifactRef): Promise<{ state: 'saved' | 'cancelled' | 'failed' | 'unknown' }>;
}
/** Independent child/read port. No IPC registration, remote rebinding or OS Save is implemented here. */
export function RetainedDeletePatches({ hostLifetime, port, referencesOnly = false }: { hostLifetime: string; port: RetainedDeletePatchPort; referencesOnly?: boolean }) {
  return <HostRetainedDeletePatches key={hostLifetime} port={port} referencesOnly={referencesOnly} />;
}
function HostRetainedDeletePatches({ port, referencesOnly }: { port: RetainedDeletePatchPort; referencesOnly: boolean }) {
  const [entries, setEntries] = useState<LocalDeletePatchEntry[]>([]), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('Reading retained files…');
  const [outcomes, setOutcomes] = useState<Record<string, string>>({});
  const lifetime = useRef({ active: true, request: 0, busy: false, transfer: undefined as AbortController | undefined });
  useEffect(() => {
    const life = lifetime.current; life.active = true;
    return () => { life.active = false; life.request++; life.transfer?.abort(); };
  }, []);
  const load = async () => {
    const life = lifetime.current;
    if (!life.active || life.busy) return;
    life.busy = true;
    const request = ++life.request;
    const current = () => life.active && life.request === request;
    setBusy(true);
    try {
      const result = validateLocalDeletePatches(await port.list());
      if (current()) { setEntries(result); setNotice(result.length ? referencesOnly ? 'Previously retained references. Host availability must be confirmed by reading; fetching does not mean saved.' : 'Available on this host until expiry. Fetching does not mean saved.' : referencesOnly ? 'This command has no confirmed retained references.' : 'No retained recovery files are currently available.'); }
    } catch { if (current()) setNotice('Retained files could not be read. Availability is unconfirmed.'); }
    finally { if (current()) { life.busy = false; setBusy(false); } }
  };
  // The integration owns a stable port for this host lifetime. Never retry a Save on mount or refresh.
  useEffect(() => { void load(); }, []);
  const save = async (entry: LocalDeletePatchEntry) => {
    const life = lifetime.current;
    if (!life.active || life.busy) return;
    life.busy = true;
    const request = ++life.request, controller = new AbortController();
    life.transfer = controller;
    const current = () => { if (!life.active || life.request !== request || controller.signal.aborted) throw new Error('retained_patch_view_retired'); };
    const show = (message: string) => { current(); setOutcomes(previous => ({ ...previous, [entry.artifact.id]: message })); };
    setBusy(true);
    try {
      // Reference-only remote Save is materialized/verified in main after its native picker, under the shared budget.
      const bytes = referencesOnly ? new Uint8Array() : await downloadRetainedDeletePatch(port, entry.artifact, controller.signal, current);
      current(); const result = await port.save(bytes, retainedDeletePatchFilename(entry), entry.artifact); current();
      show(result.state === 'saved' ? 'Saved on this computer.' : result.state === 'cancelled' ? 'Save cancelled. The host copy remains until expiry.'
        : result.state === 'failed' ? 'Save failed. The host copy remains until expiry.' : 'Save outcome is unknown. No save was retried.');
    } catch { if (life.active && life.request === request) setOutcomes(previous => ({ ...previous, [entry.artifact.id]: 'The file could not be saved. Read or save outcome is unconfirmed; the host copy may have expired.' })); }
    finally { if (life.active && life.request === request) { life.transfer = undefined; life.busy = false; setBusy(false); } }
  };
  return <section aria-label="Retained recovery files">
    <h3>Retained recovery files</h3>
    <p role="status">{notice}</p>
    <p>These files describe retained work. Availability, deletion and saving on this computer are separate outcomes. The exact restore package preserves commits and the staged/working split; the plain patch represents net working changes.</p>
    <button type="button" disabled={busy} onClick={() => void load()}>Refresh retained files</button>
    <ul>{entries.map(entry => <li key={entry.artifact.id}>
      <span>{entry.output?.format === 'plain-patch' ? 'Plain patch' : entry.output?.format === 'exact-restore' ? 'Exact restore package' : 'Recovery file (format unavailable)'}</span>
      {entry.output && <span> — {entry.output.target.agentId} in {entry.output.target.projectId}</span>}
      <p>{entry.artifact.bytes} bytes · {referencesOnly ? 'original host expiry' : 'available until'} {new Date(entry.artifact.expiresAt).toLocaleString()}</p>
      <button type="button" disabled={busy} onClick={() => void save(entry)}>Save {entry.output?.format === 'plain-patch' ? 'plain patch' : entry.output?.format === 'exact-restore' ? 'exact restore package' : 'recovery file'}</button>
      {outcomes[entry.artifact.id] && <p role="status">{outcomes[entry.artifact.id]}</p>}
    </li>)}</ul>
  </section>;
}
