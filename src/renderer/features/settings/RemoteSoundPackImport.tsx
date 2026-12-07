import { useEffect, useRef, useState } from 'react';
import { ALL_SOUND_EVENTS, SUPPORTED_SOUND_EXTENSIONS } from '../../../shared/types';
import { SOUND_PACK_IMPORT_LIMITS as LIMIT, type SoundPackImportAdmission, type SoundPackImportCapabilities,
  type SoundPackImportCatalog, type SoundPackImportInput, type SoundPackImportReceipt } from '../../../shared/remote-sound-pack-import';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { SettingsField, settingsInput } from './SettingsLayout';

export interface SoundPackImportPort {
  capabilities(host: string): Promise<SoundPackImportCapabilities>;
  catalog(host: string): Promise<SoundPackImportCatalog>;
  review(host: string, input: SoundPackImportInput): Promise<SoundPackImportAdmission>;
  submit(host: string, input: { operation: string; admission: string }): Promise<SoundPackImportReceipt>;
  status(host: string, operation: string): Promise<SoundPackImportReceipt>;
}
const port: SoundPackImportPort = {
  capabilities: h => window.clubhouse.annexClient.soundPackImportCapabilities(h),
  catalog: h => window.clubhouse.annexClient.soundPackImportCatalog(h),
  review: (h, i) => window.clubhouse.annexClient.soundPackImportReview(h, i),
  submit: (h, i) => window.clubhouse.annexClient.soundPackImportSubmit(h, i),
  status: (h, i) => window.clubhouse.annexClient.soundPackImportOutcome(h, i),
};
interface Outcome { admission: SoundPackImportAdmission; receipt?: SoundPackImportReceipt }
interface Session {
  context?: symbol; request?: symbol; busy?: boolean; catalog?: SoundPackImportCatalog; supported?: boolean;
  draft?: SoundPackImportInput['files']; name: string; replace: boolean; fresh?: boolean; error?: string;
  intent?: Outcome; previous: Outcome[];
}
const sessions = new Map<string, Session>();
let choosing = 0;
const uncertain = (o: Outcome) => !o.receipt || o.receipt.state === 'pending' || o.receipt.state === 'unknown';
const fullHistory = (s: Session) => s.previous.length >= 8 && s.previous.every(uncertain);
const empty = (): Session => ({ name: '', replace: false, previous: [] });
export function clearSoundPackImportSessionsForTesting() { sessions.clear(); }

/** Only named files, never directory traversal, archives or caller host paths. No audio is played. */
export async function readRecognizedSoundFiles(files: File[]): Promise<SoundPackImportInput['files']> {
  if (!files.length || files.length > ALL_SOUND_EVENTS.length || files.some(f => f.size > LIMIT.fileBytes || !f.size)
    || files.reduce((sum, f) => sum + f.size, 0) > LIMIT.totalBytes) throw new Error('Choose up to nine sound files, at most 2 MiB each and 4 MiB together.');
  const seen = new Set<string>();
  const result: SoundPackImportInput['files'] = [];
  for (const file of files) {
    const dot = file.name.lastIndexOf('.'), event = file.name.slice(0, dot), extension = file.name.slice(dot).toLowerCase();
    if (!(ALL_SOUND_EVENTS as readonly string[]).includes(event) || !(SUPPORTED_SOUND_EXTENSIONS as readonly string[]).includes(extension) || seen.has(event)) {
      throw new Error(`Use one file per event: ${ALL_SOUND_EVENTS.join(', ')}. Formats: MP3, WAV or OGG.`);
    }
    seen.add(event);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length !== file.size) throw new Error('The selected file changed. Choose the files again.');
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    result.push({ event: event as SoundPackImportInput['files'][number]['event'], extension: extension as SoundPackImportInput['files'][number]['extension'], data: btoa(binary) });
  }
  return result;
}

export function SoundPackImportPanel({ host, label, generation, connected, api = port }: {
  host: string; label: string; generation: string; connected: boolean; api?: SoundPackImportPort;
}) {
  const [, render] = useState(0);
  const key = JSON.stringify([host, generation, connected]);
  const context = useRef({ key, token: Symbol(), active: true });
  if (context.current.key !== key) { context.current.active = false; context.current = { key, token: Symbol(), active: true }; }
  const session = sessions.get(host) ?? empty();
  const live = (owner = context.current) => owner.active && owner === context.current && connected;
  const update = (fn: (s: Session) => Session) => {
    if (!sessions.has(host) && sessions.size >= 16) return false;
    sessions.set(host, fn(sessions.get(host) ?? empty())); render(n => n + 1); return true;
  };
  const begin = () => {
    const owner = context.current, s = sessions.get(host);
    if (!live(owner) || s?.context !== owner.token || s.busy) return;
    const request = { owner, token: Symbol(), operation: s.intent?.admission.operation };
    update(old => ({ ...old, busy: true, error: undefined, request: request.token }));
    return request;
  };
  type Request = NonNullable<ReturnType<typeof begin>>;
  const current = (r: Request) => live(r.owner) && sessions.get(host)?.context === r.owner.token
    && sessions.get(host)?.request === r.token && sessions.get(host)?.intent?.admission.operation === r.operation;
  const write = (r: Request, fn: (s: Session) => Session) => { if (!current(r)) return false; return update(fn); };
  const settled = (r: Request) => write(r, s => ({ ...s, busy: false, request: undefined }));
  const refresh = async (fresh = false) => {
    const r = begin(); if (!r) return;
    try {
      const capability = await api.capabilities(host); if (!current(r)) return;
      if (!capability.supported) { write(r, s => ({ ...s, supported: false, catalog: undefined })); return; }
      const catalog = await api.catalog(host);
      write(r, s => ({ ...s, supported: true, catalog, replace: false, fresh }));
    } catch {
      // telemetry-exempt: safe human-facing state; host errors and filesystem paths are not exposed.
      write(r, s => ({ ...s, catalog: undefined, error: `Could not read sound imports on ${label}. It may need an update or storage attention.` }));
    } finally { settled(r); }
  };
  useEffect(() => {
    const owner = context.current.active ? context.current : { key, token: Symbol(), active: true };
    context.current = owner;
    update(s => ({ ...s, context: owner.token, request: undefined, busy: false, catalog: undefined, replace: false, fresh: false }));
    if (connected) void refresh();
    return () => { owner.active = false; };
  }, [key]);
  const choose = async (files: File[]) => {
    const r = begin(); if (!r) return;
    try {
      write(r, s => ({ ...s, draft: undefined }));
      if ([...sessions.values()].filter(s => s.draft).length + choosing >= LIMIT.reviews) throw new Error('Clear another sound import draft before choosing more files.');
      choosing++;
      let draft: SoundPackImportInput['files'];
      try { draft = await readRecognizedSoundFiles(files); } finally { choosing--; }
      write(r, s => ({ ...s, draft }));
    } catch (error) {
      // telemetry-exempt: only local bounded file-selection errors reach this message.
      write(r, s => ({ ...s, error: error instanceof Error ? error.message : 'Could not read the chosen files.' }));
    } finally { settled(r); }
  };
  const submit = async () => {
    const s = sessions.get(host);
    if (!s?.catalog || !s.draft || !s.name || s.intent && !s.fresh || fullHistory(s)) return;
    const pack = s.catalog.packs.find(p => p.packId === s.name);
    if (pack && (!pack.replaceable || !pack.revision || !s.replace)) return;
    const r = begin(); if (!r) return;
    let posted = false;
    try {
      const input: SoundPackImportInput = { packId: s.name, metadata: { name: s.name }, files: s.draft,
        mode: pack ? 'replace' : 'create', expectedRevision: pack?.revision ?? null };
      const admission = await api.review(host, input);
      if (!write(r, old => ({ ...old, fresh: false, intent: { admission }, previous: old.intent ? [...old.previous.filter(uncertain), old.intent] : old.previous }))) return;
      r.operation = admission.operation;
      posted = true;
      const receipt = await api.submit(host, { operation: admission.operation, admission: admission.admission });
      write(r, old => ({ ...old, intent: { admission, receipt }, catalog: undefined, replace: false }));
    } catch {
      // telemetry-exempt: preserve original ID after a lost response; only a status read can reconcile it.
      write(r, old => ({ ...old, error: posted ? 'The import outcome is uncertain. Check its original status; it will not be submitted again.'
        : 'The host did not admit this import. Read its current packs and review a new import.' }));
    } finally { settled(r); }
  };
  const status = async (outcome: Outcome) => {
    const r = begin(); if (!r) return;
    try {
      const receipt = await api.status(host, outcome.admission.operation);
      write(r, s => s.intent?.admission.operation === outcome.admission.operation ? { ...s, intent: { ...s.intent, receipt } }
        : { ...s, previous: s.previous.map(p => p.admission.operation === outcome.admission.operation ? { ...p, receipt } : p) });
    } catch {
      // telemetry-exempt: unknown/expired lookup never grants permission to replay the original import.
      write(r, s => ({ ...s, error: 'The original outcome is unavailable. No import was retried. Read current host packs before a separate import.' }));
    } finally { settled(r); }
  };
  const active = session.context === context.current.token;
  const busy = !connected || !active || !!session.busy;
  const pack = session.catalog?.packs.find(p => p.packId === session.name);
  const showOutcome = (o: Outcome) => o.receipt?.state === 'completed' ? 'Host confirmed the import.'
    : o.receipt?.state === 'refused' ? 'Host refused the import before publication.'
      : o.receipt?.state === 'pending' ? 'Import pending on the host.' : 'Import outcome unknown.';
  return <section aria-label={`Import sounds to ${label}`} className="mt-3 text-xs space-y-2">
    <p>Import named MP3, WAV or OGG event files from this computer to {label}. Existing sound choices stay as they are.</p>
    {!connected && <p>Host offline. {session.draft ? 'Your draft and original outcome are retained.' : 'Your original outcome is retained.'}</p>}
    {session.error && <p role="alert">{session.error}</p>}
    {active && session.supported === false && <p>This host cannot currently publish sound packs safely. Use its local folder picker.</p>}
    <button type="button" disabled={busy} onClick={() => void refresh(true)}>{session.intent ? 'Review current host packs for a separate import' : 'Read host packs'}</button>
    {session.intent && <div role="status">{showOutcome(session.intent)} <button type="button" disabled={busy} onClick={() => void status(session.intent!)}>Check original import status</button></div>}
    {session.previous.map((o, i) => <div key={o.admission.operation}>Earlier import {i + 1}: {showOutcome(o)} <button type="button" disabled={busy} onClick={() => void status(o)}>Check earlier import {i + 1} status</button></div>)}
    {active && session.catalog && <>
      <label>Pack name <input aria-label="Imported pack name" value={session.name} maxLength={80} disabled={busy} onChange={e => update(s => ({ ...s, name: e.target.value, replace: false }))} /></label>
      <label>Event sound files <input aria-label="Event sound files" type="file" multiple accept=".mp3,.wav,.ogg" disabled={busy} onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void choose(files); }} /></label>
      {session.draft && <p>Chosen: {session.draft.map(f => `${f.event}${f.extension}`).join(', ')}</p>}
      {pack && (pack.replaceable ? <label><input aria-label="Replace existing host pack" type="checkbox" checked={session.replace} disabled={busy} onChange={e => update(s => ({ ...s, replace: e.target.checked }))} />Replace the existing {pack.packId} pack reviewed on {label}.</label>
        : <p>This existing pack cannot be replaced by this importer. Use its host’s local picker.</p>)}
      <button type="button" disabled={busy || !session.name || !session.draft || !!session.intent && !session.fresh || !!pack && (!pack.replaceable || !session.replace) || fullHistory(session)} onClick={() => void submit()}>Import to {label}</button>
    </>}
    {session.draft && (!active || !session.catalog) && <p>Your chosen files are retained. Read current host packs before a separate import.</p>}
    {/* Local only: it needs no connection or pack read, and sends nothing. Off while a request could still use the draft. */}
    {session.draft && <button type="button" disabled={!!session.busy} onClick={() => update(s => ({ ...s, draft: undefined }))}>Clear chosen files</button>}
  </section>;
}

export function RemoteSoundPackImport() {
  const satellites = useAnnexClientStore(s => s.satellites);
  const [host, setHost] = useState('');
  const generation = useRemoteHumanLifetime(host);
  const selected = satellites.find(s => s.fingerprint === host);
  return <div className="mt-3">
    <SettingsField label="Import sound files to a paired computer" htmlFor="remote-sound-import-computer">
      <select id="remote-sound-import-computer" aria-label="Sound import computer" className={settingsInput} value={host} onChange={e => setHost(e.target.value)}>
        <option value="">Choose a computer</option>{satellites.map(s => <option key={s.fingerprint} value={s.fingerprint}>{s.alias || s.fingerprint}</option>)}
      </select>
    </SettingsField>
    {host && <SoundPackImportPanel key={host} host={host} label={selected?.alias || 'Selected computer'} generation={generation} connected={selected?.state === 'connected' && !selected.needsPairing} />}
  </div>;
}
