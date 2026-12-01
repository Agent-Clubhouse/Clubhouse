/** Durable pairing credentials. Observations share the snapshot, never the commit cadence. */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import type { AnnexPeer, AnnexPeerStoreProblem } from '../../shared/types';
import { annexEphemeralSession } from './annex-network-profile';
import { replaceFileSync } from './settings-store';
import { appLog } from './log-service';
import { devicesChanged } from './annex-device-signal';

export const PEER_OBSERVATION_FLUSH_MS = 30_000;
const PRIVATE_MODE = 0o600;
const trustSignature = (rows: AnnexPeer[]) => JSON.stringify(rows.map((peer) => ({
  fingerprint: peer.fingerprint, publicKey: peer.publicKey, role: peer.role, kind: peer.kind,
  tlsCertificateFingerprint: peer.tlsCertificateFingerprint, tlsCertificatePem: peer.tlsCertificatePem,
  pairingId: peer.pairingId, pairedAt: peer.pairedAt, networkPending: peer.networkPending,
})));
let current: AnnexPeerStore | undefined;
let quitHooksInstalled = false;

function parsePeers(raw: string): AnnexPeer[] {
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows) || !rows.every((row) => row && typeof row === 'object' && !Array.isArray(row)
    && typeof row.fingerprint === 'string' && row.fingerprint.length > 0 && typeof row.publicKey === 'string'
    && typeof row.pairedAt === 'string'
    && ['alias', 'icon', 'color', 'lastSeen', 'typedHost', 'typedHostCert', 'tlsCertificateFingerprint', 'tlsCertificatePem', 'pairingId']
      .every((key) => row[key] === undefined || typeof row[key] === 'string')
    && ['knownHosts', 'privateHosts'].every((key) => row[key] === undefined || Array.isArray(row[key]) && row[key].every((host: unknown) => typeof host === 'string')))) throw new Error('annex_peer_store_invalid');
  return rows as AnnexPeer[];
}
type ReadResult = { state: 'good'; rows: AnnexPeer[] } | { state: 'missing' | 'unreadable' };
function read(file: string): ReadResult {
  try { return { state: 'good', rows: parsePeers(fs.readFileSync(file, 'utf8')) }; }
  catch (error) { return { state: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
}
const problem = (code: AnnexPeerStoreProblem['code']): AnnexPeerStoreProblem => ({
  code,
  message: code === 'unreadable' ? 'Annex could not read its saved pairings. The pairing files have been kept and changes are blocked.'
    : code === 'backup-failed' ? 'Annex saved its pairings, but could not refresh their recovery backup.'
      : 'Annex could not save its pairing files. The last complete files have been kept.',
  action: code === 'unreadable' ? 'Restore annex-peers.json or its .bak, then reopen this page; or use Reset Annex below to forget all pairings.'
    : 'Check available disk space and file permissions, then try again.',
});

export class AnnexPeerStore {
  private loaded = false;
  private blocked = false;
  private committed: string | undefined;
  private committedTrust: string | undefined;
  private pending: string | undefined;
  private backupPending: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private notice: AnnexPeerStoreProblem | undefined;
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
    this.loaded = true;
    if (this.file === null) { this.committed = '[]'; this.committedTrust = trustSignature([]); return []; }
    const main = read(this.file);
    if (main.state === 'good') {
      this.blocked = false; this.notice = undefined;
      this.committed = JSON.stringify(main.rows, null, 2);
      this.committedTrust = trustSignature(main.rows);
      return main.rows;
    }
    const backup = read(`${this.file}.bak`);
    if (backup.state === 'good') {
      this.blocked = false;
      this.committed = JSON.stringify(backup.rows, null, 2);
      this.committedTrust = trustSignature(backup.rows);
      try {
        replaceFileSync(this.file, this.committed, PRIVATE_MODE, { syncDirectory: true });
        this.notice = undefined;
        this.backupPending = this.committed;
        this.refreshBackup();
        appLog('core:annex', 'warn', 'Recovered Annex pairings from their backup', { meta: { code: 'peer_store_recovered' } });
      } catch { this.report('write-failed'); }
      return backup.rows;
    }
    if (main.state === 'missing' && backup.state === 'missing') {
      this.blocked = false; this.notice = undefined; this.committed = '[]'; this.committedTrust = trustSignature([]); return [];
    }
    this.blocked = true;
    this.report('unreadable');
    return [];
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
      replaceFileSync(`${this.file}.bak`, this.backupPending, PRIVATE_MODE, { syncDirectory: true });
      this.backupPending = undefined; this.notice = undefined;
    } catch { this.report('backup-failed'); }
  }

  /** Immediate trust commit; also consumes any pending observation snapshot. */
  save(rows: AnnexPeer[], explicitReset = false): void {
    if (!this.loaded) this.load();
    if (!explicitReset) this.assertWritable();
    const body = JSON.stringify(rows, null, 2);
    parsePeers(body); // Never promote a malformed proposed snapshot into a good backup.
    if (this.file === null) { this.committed = body; this.committedTrust = trustSignature(rows); this.clearPending(); return; }
    if (body === this.committed && !this.blocked) { this.clearPending(); this.refreshBackup(); return; }
    try {
      replaceFileSync(this.file, body, PRIVATE_MODE, { syncDirectory: true, onRenamed: () => {
        this.committed = body; this.committedTrust = trustSignature(rows);
        this.blocked = false; this.clearPending(); this.backupPending = body;
      } });
    } catch (error) { this.report(this.blocked ? 'unreadable' : 'write-failed'); throw error; }
    this.refreshBackup();
  }

  hasCommitted(rows: AnnexPeer[]): boolean { return !this.blocked && this.committed === JSON.stringify(rows, null, 2); }

  /** Cache updates are immediate; only their disk snapshot is coalesced. */
  observe(rows: AnnexPeer[]): void {
    this.assertWritable();
    if (this.file === null) return;
    // Future observation callers cannot accidentally defer an authority change.
    if (trustSignature(rows) !== this.committedTrust) { this.save(rows); return; }
    const body = JSON.stringify(rows, null, 2);
    if (body === this.committed) { this.clearPending(); return; }
    this.pending = body;
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, PEER_OBSERVATION_FLUSH_MS);
      this.timer.unref?.();
    }
  }

  flush(): boolean {
    if (!this.pending || this.file === null || this.blocked) return true;
    try { this.save(parsePeers(this.pending)); return true; }
    catch {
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
export function peekPeerStoreProblem(): AnnexPeerStoreProblem | undefined { return current?.problem; }
export function flushPeerObservations(): void { current?.flush(); }
export function resetPeerPersistenceForTests(): void { current?.dispose(); current = undefined; }
