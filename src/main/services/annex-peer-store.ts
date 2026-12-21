/** Durable pairing credentials. Observations share the snapshot, never the commit cadence. */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import type { AnnexPeer, AnnexPeerStoreProblem } from '../../shared/types';
import { annexEphemeralSession } from './annex-network-profile';
import { backupUnreadableFile, countLeftoverTempFiles, replaceFileSync } from './settings-store';
import { readStateFileSync, readStateFileWithBackupSync, writeStateFileWithBackupSync } from '../util/state-file-backup';
import { appLog } from './log-service';
import { devicesChanged } from './annex-device-signal';
import { copySavedPairing, decodeSavedPairing, encodeSavedPairings, freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';

export const PEER_OBSERVATION_FLUSH_MS = 30_000;
const PRIVATE_MODE = 0o600;
/**
 * Every known field's commit class. `trust` changes commit immediately and invalidate the
 * backup first; `observation` changes are coalesced; `retained` fields are saved as they are.
 * A field missing here fails to compile; a key unknown at runtime is treated as `trust`.
 */
export const PEER_FIELD_CLASS: Record<keyof AnnexPeer, 'trust' | 'observation' | 'retained'> = {
  fingerprint: 'trust', publicKey: 'trust', role: 'trust', kind: 'trust',
  tlsCertificateFingerprint: 'trust', tlsCertificatePem: 'trust', pairingId: 'trust', pairedAt: 'trust', networkPending: 'trust',
  lastSeen: 'observation', knownHosts: 'observation', hostPorts: 'observation', mainPort: 'observation', sharedEndpoints: 'observation',
  alias: 'retained', icon: 'retained', color: 'retained', typedHost: 'retained', typedHostCert: 'retained', privateHosts: 'retained',
  announcedReach: 'retained', heldRoutes: 'retained', addedBy: 'retained', client: 'retained',
};
const knownPeerField = (key: string): key is keyof AnnexPeer => Object.prototype.hasOwnProperty.call(PEER_FIELD_CLASS, key);
const TRUST_FIELDS = (Object.keys(PEER_FIELD_CLASS) as (keyof AnnexPeer)[]).filter((key) => PEER_FIELD_CLASS[key] === 'trust');
const trustSignature = (rows: AnnexPeer[]) => JSON.stringify(rows.map((peer) => {
  const fields = peer as unknown as Record<string, unknown>;
  return {
    ...Object.fromEntries(TRUST_FIELDS.map((key) => [key, fields[key]])),
    incarnation: savedPairingIncarnation(peer),
    // Keys from a newer or unknown writer count as trust, compared by value.
    unknown: Object.keys(fields).filter((key) => !knownPeerField(key) && fields[key] !== undefined).sort().map((key) => [key, fields[key]]),
  };
}));
let current: AnnexPeerStore | undefined;
let quitHooksInstalled = false;
let leftoverTempFilesCounted = false;

function parseMainPeers(raw: string): AnnexPeer[] {
  const rows: unknown = JSON.parse(raw);
  // Legacy rows may contain only retained display/pairing fields. Preserve
  // them without inferring transport authority or discarding the whole cache.
  // A truncated/non-list store is unreadable, never an empty writable list.
  if (!Array.isArray(rows) || !rows.every((row) => row && typeof row === 'object' && !Array.isArray(row))) throw new Error('annex_peer_store_invalid');
  return (rows as AnnexPeer[]).map(decodeSavedPairing);
}
function parseTrustedPeers(raw: string): AnnexPeer[] {
  const rows = parseMainPeers(raw);
  const seen = new Set<string>();
  for (const row of rows) {
    if (typeof row.fingerprint !== 'string' || !row.fingerprint.trim() || seen.has(row.fingerprint.toLowerCase())
      || typeof row.publicKey !== 'string' || typeof row.pairedAt !== 'string') throw new Error('annex_peer_snapshot_invalid');
    seen.add(row.fingerprint.toLowerCase());
    if (row.role !== undefined && !['controller', 'satellite', 'member'].includes(row.role)
      || row.kind !== undefined && !['desktop', 'phone'].includes(row.kind)
      || row.networkPending !== undefined && typeof row.networkPending !== 'boolean') throw new Error('annex_peer_snapshot_invalid');
    const fields = row as unknown as Record<string, unknown>;
    const port = (value: unknown) => Number.isInteger(value) && Number(value) > 0 && Number(value) <= 65535;
    const ports = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(port);
    if (row.mainPort !== undefined && !(row.mainPort === 0 || port(row.mainPort))
      || row.hostPorts !== undefined && !ports(row.hostPorts) || row.sharedEndpoints !== undefined && !ports(row.sharedEndpoints)) throw new Error('annex_peer_snapshot_invalid');
    if (row.announcedReach !== undefined && (!row.announcedReach || typeof row.announcedReach !== 'object'
      || !Array.isArray(row.announcedReach.hosts) || !row.announcedReach.hosts.every((host) => typeof host === 'string')
      || row.announcedReach.port !== undefined && !port(row.announcedReach.port))) throw new Error('annex_peer_snapshot_invalid');
    if (row.heldRoutes !== undefined && (!row.heldRoutes || typeof row.heldRoutes !== 'object' || Array.isArray(row.heldRoutes)
      || row.heldRoutes.certFingerprint !== undefined && typeof row.heldRoutes.certFingerprint !== 'string'
      || row.heldRoutes.heldAt !== undefined && typeof row.heldRoutes.heldAt !== 'string'
      || row.heldRoutes.typedHost !== undefined && typeof row.heldRoutes.typedHost !== 'string'
      || row.heldRoutes.knownHosts !== undefined && (!Array.isArray(row.heldRoutes.knownHosts) || !row.heldRoutes.knownHosts.every((host) => typeof host === 'string'))
      || row.heldRoutes.hostPorts !== undefined && !ports(row.heldRoutes.hostPorts))) throw new Error('annex_peer_snapshot_invalid');
    if (['alias', 'icon', 'color', 'lastSeen', 'typedHost', 'typedHostCert', 'tlsCertificateFingerprint', 'tlsCertificatePem', 'pairingId', 'addedBy']
      .some((key) => fields[key] !== undefined && typeof fields[key] !== 'string')
      || ['knownHosts', 'privateHosts'].some((key) => fields[key] !== undefined && (!Array.isArray(fields[key]) || !fields[key].every((host: unknown) => typeof host === 'string')))) throw new Error('annex_peer_snapshot_invalid');
  }
  return rows;
}
/** A row can be normalized only if doing so does not migrate retained legacy data. */
export function isStrictPeerSnapshotRow(row: AnnexPeer): boolean {
  try { parseTrustedPeers(JSON.stringify([row])); return true; } catch {
    // telemetry-exempt: validation predicate; no file mutation or private error reporting.
    return false;
  }
}

export const OBSERVATION_FIELDS: ReadonlySet<string> = new Set(['lastSeen', 'knownHosts', 'hostPorts', 'mainPort', 'sharedEndpoints']);
// Compare every other field, including unknown retained fields. Observations
// cannot bless a new row or hide any identity, authority or user-setting change.
const retainedRowKey = (row: AnnexPeer) => encodeSavedPairings([copySavedPairing(row, Object.fromEntries(
  Object.entries(row).filter(([key]) => !OBSERVATION_FIELDS.has(key)),
) as unknown as AnnexPeer)]);

function validateProposedPeers(raw: string, committed: string | undefined): void {
  const rows = parseMainPeers(raw);
  const retained = new Map<string, number>();
  for (const row of committed ? parseMainPeers(committed) : []) {
    const key = retainedRowKey(row);
    retained.set(key, (retained.get(key) ?? 0) + 1);
  }
  const identities = new Map<string, number>();
  for (const row of rows) {
    if (typeof row.fingerprint !== 'string') continue;
    const key = row.fingerprint.toLowerCase();
    identities.set(key, (identities.get(key) ?? 0) + 1);
  }
  for (const row of rows) {
    const key = retainedRowKey(row);
    const remaining = retained.get(key) ?? 0;
    if (remaining > 0) { retained.set(key, remaining - 1); continue; }
    // A legacy row with only observation updates is retained, never blessed as a newly valid row.
    // New/changed rows must validate, and cannot collide with any retained row.
    parseTrustedPeers(JSON.stringify([row]));
    if ((identities.get(row.fingerprint.toLowerCase()) ?? 0) > 1) throw new Error('annex_peer_snapshot_invalid');
  }
}
const READ_RETRY_CODES = new Set(['EMFILE', 'ENFILE', 'EACCES', 'EPERM', 'EBUSY', 'EIO', 'EAGAIN', 'ETIMEDOUT']);
const READ_RETRY_DELAYS_MS = [10, 20];
const readWait = new Int32Array(new SharedArrayBuffer(4));
function readPeerBytes(file: string): string {
  for (let attempt = 0; ; ++attempt) {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const delay = READ_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !READ_RETRY_CODES.has(code ?? '')) throw error;
      Atomics.wait(readWait, 0, 0, delay);
    }
  }
}
const peerReader = (parse: (raw: string) => AnnexPeer[]) => ({ parse, read: readPeerBytes });
const read = (file: string, parse: (raw: string) => AnnexPeer[]) => readStateFileSync(file, peerReader(parse));
const INVALID_BACKUP = JSON.stringify({ invalid: true, reason: 'trust-change' });
const problem = (code: AnnexPeerStoreProblem['code']): AnnexPeerStoreProblem => ({
  code,
  message: code === 'read-failed' ? 'Annex could not open its saved pairings. Changes are blocked; the files have not been replaced.' : code === 'unreadable' ? 'Annex could not read its saved pairings. The pairing files have been kept and changes are blocked.'
    : code === 'backup-failed' ? 'Annex saved its pairings, but could not refresh their recovery backup.'
      : 'Annex could not save its pairing files. The last complete files have been kept.',
  action: code === 'read-failed' ? 'Check file permissions or close software using the pairing files, then reopen this page to retry.' : code === 'unreadable' ? 'Restore annex-peers.json or its .bak, then reopen this page; or use Reset Annex below to forget all pairings.'
    : 'Check available disk space and file permissions, then try again.',
});

export class AnnexPeerStore {
  private loaded = false;
  private blocked = false;
  private committed: string | undefined;
  private committedTrust: string | undefined;
  private pending: string | undefined;
  private backupPending: string | undefined;
  private backupMissing = false;
  private needsMainRestore = false;
  private preserveCorruptMain = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private notice: AnnexPeerStoreProblem | undefined;
  private loading = false;
  private recovered = false;
  constructor(private readonly file: string | null) {}

  get problem(): AnnexPeerStoreProblem | undefined { return this.notice && { ...this.notice }; }
  get readOnly(): boolean { return this.blocked; }
  private report(code: AnnexPeerStoreProblem['code']): void {
    const changed = this.notice?.code !== code;
    if (changed) appLog('core:annex', 'warn', 'Annex pairing store needs attention', { meta: { code: `peer_store_${code}` } });
    this.notice = problem(code);
    if (changed) queueMicrotask(() => devicesChanged('last-seen'));
  }

  load(): AnnexPeer[] {
    this.loading = true;
    try { return this.loadFiles(); } finally { this.loading = false; }
  }
  private loadFiles(): AnnexPeer[] {
    this.loaded = true;
    if (this.file === null) { this.committed = '[]'; this.committedTrust = trustSignature([]); return []; }
    const { primary: main, backup: fallback } = readStateFileWithBackupSync(this.file, {
      backupPath: `${this.file}.bak`, primary: peerReader(parseMainPeers), backup: peerReader(parseTrustedPeers),
      // An IO failure must never promote older trust over a temporarily locked main.
      shouldFallback: (primary) => primary.state !== 'io-failed',
    });
    if (main.state === 'io-failed') { this.blocked = true; this.report('read-failed'); return []; }
    if (main.state === 'good') {
      this.blocked = false; this.notice = undefined;
      this.committed = encodeSavedPairings(main.value);
      this.committedTrust = trustSignature(main.value);
      return this.migrateIncarnations(main.value);
    }
    // Fallback is populated for every missing/corrupt main; IO failures returned above.
    const backup = fallback!;
    this.backupMissing = backup.state === 'missing';
    if (backup.state === 'good') {
      this.blocked = false;
      this.committed = encodeSavedPairings(backup.value);
      this.committedTrust = trustSignature(backup.value);
      this.needsMainRestore = true;
      this.recovered = true;
      this.preserveCorruptMain = main.state === 'corrupt';
      try {
        if (this.preserveCorruptMain) { backupUnreadableFile(this.file, PRIVATE_MODE); this.preserveCorruptMain = false; }
        replaceFileSync(this.file, this.committed, PRIVATE_MODE, { syncDirectory: true, onRenamed: () => { this.needsMainRestore = false; } });
        this.notice = undefined;
        this.backupPending = this.committed;
        this.refreshBackup();
        appLog('core:annex', 'warn', 'Recovered Annex pairings from their backup', { meta: { code: 'peer_store_recovered' } });
      } catch {
        // telemetry-exempt: report the bounded persistence problem, never credential/error contents.
        this.report('write-failed');
      }
      if (this.needsMainRestore && backup.value.some(row => row.role && row.tlsCertificateFingerprint && !savedPairingIncarnation(row))) {
        this.blocked = true; return [];
      }
      return this.migrateIncarnations(backup.value);
    }
    if (main.state === 'missing' && backup.state === 'missing') {
      this.blocked = false; this.notice = undefined; this.committed = '[]'; this.committedTrust = trustSignature([]); return [];
    }
    this.blocked = true;
    this.report(backup.state === 'io-failed' ? 'read-failed' : 'unreadable');
    return [];
  }

  /** No newly minted authority is exposed until its private snapshot committed. */
  private migrateIncarnations(rows: AnnexPeer[]): AnnexPeer[] {
    const counts = new Map<string, number>();
    for (const row of rows) if (typeof row.fingerprint === 'string') {
      const key = row.fingerprint.toLowerCase(); counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let changed = false;
    const next = rows.map(row => {
      if (savedPairingIncarnation(row) || !row.role || !row.tlsCertificateFingerprint
        || typeof row.fingerprint !== 'string' || counts.get(row.fingerprint.toLowerCase()) !== 1 || !isStrictPeerSnapshotRow(row)) return row;
      changed = true; return freshSavedPairing(row);
    });
    if (!changed) return rows;
    try { this.save(next); return next; }
    catch { // telemetry-exempt: no private incarnation/error contents; require a fresh durable read.
      this.blocked = true; this.report('write-failed'); return [];
    }
  }

  private clearPending(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined; this.pending = undefined;
  }
  private assertWritable(): void {
    if (!this.loaded) this.load();
    if (this.blocked) throw new Error('Annex saved pairings are unreadable. Restore the pairing files or explicitly Reset Annex in Settings.');
  }
  private refreshBackup(): void {
    if (!this.backupPending || this.file === null) return;
    try {
      replaceFileSync(`${this.file}.bak`, this.backupPending, PRIVATE_MODE, { syncDirectory: true,
        onRenamed: () => { this.backupMissing = false; } });
      this.backupPending = undefined; this.backupMissing = false; this.notice = undefined;
    } catch {
      // telemetry-exempt: report the bounded persistence problem, never credential/error contents.
      this.report('backup-failed');
    }
  }

  /**
   * For the explicit Reset only: copy aside each saved file that can't be read, before it is
   * replaced. A readable main file leaves nothing to keep. Throws if a copy can't be made.
   */
  keepUnreadableCopies(): void {
    if (this.file === null) return;
    const main = read(this.file, parseMainPeers).state;
    if (main === 'good') return;
    const backupFile = `${this.file}.bak`;
    const backup = read(backupFile, parseTrustedPeers).state;
    try {
      if (main !== 'missing') backupUnreadableFile(this.file, PRIVATE_MODE);
      if (backup === 'corrupt' || backup === 'io-failed') backupUnreadableFile(backupFile, PRIVATE_MODE);
    } catch {
      appLog('core:annex', 'warn', 'Annex reset stopped: a recovery copy could not be saved', { meta: { code: 'peer_store_recovery_copy_failed' } });
      throw new Error('Annex could not save a recovery copy of its unreadable pairing files, so they were not reset. Check disk space and file permissions, then try again.');
    }
  }

  /** Immediate trust commit; also consumes any pending observation snapshot. */
  save(rows: AnnexPeer[], explicitReset = false): void {
    if (!this.loaded) this.load();
    if (!explicitReset) this.assertWritable();
    const body = encodeSavedPairings(rows);
    if (this.file === null) { this.committed = body; this.committedTrust = trustSignature(rows); this.clearPending(); return; }
    try { validateProposedPeers(body, this.committed); }
    catch (error) { this.report('write-failed'); throw error; }
    if (body === this.committed && !this.blocked && !this.needsMainRestore) { this.clearPending(); this.refreshBackup(); return; }
    try {
      if (this.preserveCorruptMain) { backupUnreadableFile(this.file, PRIVATE_MODE); this.preserveCorruptMain = false; }
      // Invalidate DURABLY before publishing new authority. A crash anywhere
      // after main rename, or a failed refresh, can never promote older trust.
      const invalidateBackup = trustSignature(rows) !== this.committedTrust && !this.backupMissing;
      writeStateFileWithBackupSync(this.file, body, {
        backupPath: `${this.file}.bak`, mode: PRIVATE_MODE,
        backup: invalidateBackup ? { kind: 'body', body: INVALID_BACKUP } : { kind: 'preserve' },
        backupOptions: { syncDirectory: true }, onBackupWritten: () => { this.backupPending = undefined; },
        options: { syncDirectory: true, onRenamed: () => {
          this.needsMainRestore = false; this.committed = body; this.committedTrust = trustSignature(rows);
          this.blocked = false; this.clearPending(); this.backupPending = body;
        } },
      });
    } catch (error) { this.report(this.blocked ? 'unreadable' : 'write-failed'); throw error; }
    this.refreshBackup();
    if (!explicitReset) this.countLeftoverTempFiles();
  }

  /** Once per process, after a normal commit whose backup refresh succeeded: count only, never remove. */
  private countLeftoverTempFiles(): void {
    if (leftoverTempFilesCounted || this.file === null || this.loading || this.recovered || this.blocked
      || this.notice || this.backupPending !== undefined || this.needsMainRestore) return;
    leftoverTempFilesCounted = true;
    const count = countLeftoverTempFiles(this.file);
    if (count > 0) appLog('core:annex', 'info', 'Found leftover Annex pairing temp files', { meta: { count } });
  }

  hasCommitted(rows: AnnexPeer[]): boolean { return !this.blocked && this.committed === encodeSavedPairings(rows); }

  /** Cache updates are immediate; only their disk snapshot is coalesced. */
  observe(rows: AnnexPeer[]): void {
    this.assertWritable();
    if (this.file === null) return;
    // Future observation callers cannot accidentally defer an authority change.
    if (trustSignature(rows) !== this.committedTrust) { this.save(rows); return; }
    const body = encodeSavedPairings(rows);
    if (body === this.committed) { this.clearPending(); return; }
    this.pending = body;
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, PEER_OBSERVATION_FLUSH_MS);
      this.timer.unref?.();
    }
  }

  flush(): boolean {
    if (!this.pending || this.file === null || this.blocked) return true;
    try { this.save(parseMainPeers(this.pending)); return true; }
    catch {
      // telemetry-exempt: save already reports a bounded problem; quit/timer flush must not throw.
      if (!this.notice) this.report('write-failed');
      return false; // No timer/quit exception; keep the last complete snapshot.
    }
  }
  dispose(): void { this.clearPending(); }
}

export function annexPeerStore(): AnnexPeerStore {
  if (!current) current = new AnnexPeerStore(annexEphemeralSession() ? null : path.join(app.getPath('userData'), 'annex-peers.json'));
  if (!quitHooksInstalled && typeof app.on === 'function') {
    app.on('before-quit', flushPeerObservations);
    app.on('will-quit', flushPeerObservations);
    quitHooksInstalled = true;
  }
  return current;
}
/** Read-only status access never initializes, reads, recovers or writes a store. */
export function peerStoreIsReadOnly(): boolean { return current?.readOnly === true; }
export function peekPeerStoreProblem(): AnnexPeerStoreProblem | undefined { return current?.problem; }
export function flushPeerObservations(): void { current?.flush(); }
export function resetPeerPersistenceForTests(): void { current?.dispose(); current = undefined; leftoverTempFilesCounted = false; }
