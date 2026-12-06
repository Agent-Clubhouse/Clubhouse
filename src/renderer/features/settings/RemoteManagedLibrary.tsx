import { useEffect, useState } from 'react';
import { isManagedLibraryPage, MANAGED_LIBRARY_KINDS, MANAGED_LIBRARY_LIMITS, type ManagedLibraryKind, type ManagedLibraryPage, type ManagedLibraryQuery } from '../../../shared/remote-managed-library';
import { Button } from '../../components/Button';
import { SettingsField, SettingsSection, settingsInput } from './SettingsLayout';
const names = { block: 'Blocks', skill: 'Skills', mcp: 'MCP servers', template: 'Templates' };
/** Only one exact page is displayed. Reload discards the previous selection; no payload actions exist. */
export function RemoteManagedLibrary({ host, name }: { host: string; name: string }) {
  const [query, select] = useState<ManagedLibraryQuery>({ kind: 'block' }), [attempt, reload] = useState(0);
  const [snapshot, setPage] = useState<ManagedLibraryPage | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true; setPage(null); setFailed(false);
    void window.clubhouse.annexClient.getManagedLibrary(host, query).then(value => {
      if (!current) return;
      if (isManagedLibraryPage(value) && (value.state === 'unavailable' || value.kind === query.kind && value.offset === (query.offset ?? 0) && (query.selection === undefined || value.selection === query.selection))) setPage(value); else setFailed(true);
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [host, query, attempt]);
  const page = snapshot?.state === 'recorded' && (snapshot.kind !== query.kind || snapshot.offset !== (query.offset ?? 0) || query.selection !== undefined && snapshot.selection !== query.selection) ? null : snapshot;
  return <SettingsSection title={`Managed library on ${name}`}>
    <p className="text-xs text-ctp-subtext0">Read-only recorded metadata. Payloads, integrity, applicability and consumer counts have not been verified.</p>
    <SettingsField label={`Library category on ${name}`} htmlFor={`remote-library-kind-${host}`}>
      <select id={`remote-library-kind-${host}`} aria-label={`Library category on ${name}`} className={settingsInput} value={query.kind} onChange={e => select({ kind: e.target.value as ManagedLibraryKind })}>
        {MANAGED_LIBRARY_KINDS.map(kind => <option key={kind} value={kind}>{names[kind]}</option>)}
      </select>
    </SettingsField>
    {!page && !failed && <p role="status">Reading managed library on {name}…</p>}
    {failed && <p role="status">Could not read the managed library on {name}. It may be offline or need a newer Clubhouse.</p>}
    {page?.state === 'unavailable' && <p role="status">Managed library on {name} is unavailable ({page.reason}). Reload to start a new selection.</p>}
    {page?.state === 'recorded' && <>
      <p>{page.total === 0 ? 'No recorded entries in this category.' : `Recorded entries ${page.offset + 1}–${page.offset + page.rows.length} of ${page.total}.`}</p>
      <ul aria-label={`${names[page.kind]} metadata on ${name}`}>
        {page.rows.map(row => <li key={row.id} className="break-words text-xs">
          <p>{row.name} ({row.id})</p>
          <p>{row.revision === null ? 'No recorded numeric revision' : `Recorded revision ${row.revision}`} · {row.builtin ? 'Built-in' : row.source}</p>
          {row.description !== null && <p className="whitespace-pre-wrap">{row.description}</p>}
        </li>)}
      </ul>
      <Button disabled={page.offset === 0} onClick={() => select({ kind: page.kind, offset: page.offset - MANAGED_LIBRARY_LIMITS.pageSize, selection: page.selection })}>Previous library page</Button>
      <Button disabled={page.next === null} onClick={() => { if (page.next !== null) select({ kind: page.kind, offset: page.next, selection: page.selection }); }}>Next library page</Button>
    </>}
    <Button onClick={() => { select({ kind: query.kind }); reload(n => n + 1); }}>Reload managed library on {name}</Button>
  </SettingsSection>;
}
