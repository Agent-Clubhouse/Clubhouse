/** Best-effort display metadata. This store never reads or writes pairing credentials. */
import * as fs from 'fs';
import { parseAnnexClientInfo, type AnnexClientInfo } from '../../shared/annex-client-info';
import { replaceFile } from './settings-store';
import { appLog } from './log-service';

export const PEER_CLIENT_LIMIT = 256;
export const PEER_CLIENT_WRITE_DELAY_MS = 1000;
const MAX_FILE_BYTES = 256 * 1024;
interface ClientRecord { peer: string; association: string; client: AnnexClientInfo }

export class AnnexPeerClientsStore {
  private records = new Map<string, ClientRecord>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private revision = 0;
  private savedRevision = 0;
  private writing: Promise<void> | undefined;

  constructor(private readonly file: string | null) {
    if (file === null) return;
    // Bounded, read-only loading: no recovery, backups, sweeping or writes.
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, 'r');
      if (fs.fstatSync(fd).size > MAX_FILE_BYTES) return;
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (size > MAX_FILE_BYTES) return;
      const rows: unknown = JSON.parse(buffer.subarray(0, size).toString('utf8'));
      if (!Array.isArray(rows) || rows.length > PEER_CLIENT_LIMIT) return;
      const valid = new Map<string, ClientRecord>();
      for (const row of rows) {
        if (!row || typeof row !== 'object' || typeof row.peer !== 'string' || row.peer.length > 256 || !/^[a-f0-9]{64}$/.test(row.association)) return;
        const client = parseAnnexClientInfo(row.client);
        if (!client || valid.has(row.peer)) return;
        valid.set(row.peer, { peer: row.peer, association: row.association, client });
      }
      this.records = valid;
    } catch { /* telemetry-exempt: missing or partial informational metadata is unknown */ }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* telemetry-exempt: informational read cleanup only */ } } }
  }

  get(peer: string, association: string): AnnexClientInfo | null {
    const row = this.records.get(peer);
    return row?.association === association ? { ...row.client } : null;
  }

  observe(peer: string, association: string, raw: unknown): boolean {
    if (raw === undefined || peer.length > 256 || !/^[a-f0-9]{64}$/.test(association)) return false;
    const client = parseAnnexClientInfo(raw);
    const row = client ? { peer, association, client } : undefined;
    if (JSON.stringify(this.records.get(peer)) === JSON.stringify(row)) return false;
    this.records.delete(peer);
    if (row) this.records.set(peer, row);
    while (this.records.size > PEER_CLIENT_LIMIT) this.records.delete(this.records.keys().next().value!);
    ++this.revision;
    this.schedule();
    return true;
  }

  private schedule(): void {
    if (this.file === null || this.timer || this.writing) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, PEER_CLIENT_WRITE_DELAY_MS);
    this.timer.unref?.();
  }

  /** Serialized atomic replacement. Connection processing never awaits this work. */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.writing) { await this.writing; return; }
    if (this.file === null || this.savedRevision === this.revision) return;
    const revision = this.revision;
    const body = JSON.stringify([...this.records.values()]);
    const file = this.file;
    this.writing = (async () => {
      try { await replaceFile(file, body, 0o600); this.savedRevision = revision; }
      catch { appLog('core:annex', 'warn', 'Could not persist Annex client metadata', { meta: { code: 'client_info_store_failed' } }); }
    })();
    await this.writing;
    this.writing = undefined;
    // Coalesce observations arriving during an atomic write. A failed write is
    // retried only on a later observation, never in an unbounded retry loop.
    if (this.revision !== revision) this.schedule();
  }

  dispose(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
}
