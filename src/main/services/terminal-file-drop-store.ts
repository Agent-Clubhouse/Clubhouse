import * as fs from 'node:fs/promises';
import * as syncFs from 'node:fs';
import * as path from 'node:path';
import { constants, type Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT, hasTerminalDropControl, type TerminalDropManifest } from '../../shared/terminal-file-drop';
import { TerminalDropError, type TerminalDropStage, type TerminalDropStore } from './terminal-file-drop';

export type TerminalDropShell = 'posix' | 'powershell' | 'cmd';
const fail = (code: string): never => { throw new TerminalDropError(code); };
const identity = (s: Stats) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
const version = (s: Stats) => `${identity(s)}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FILE = /^file-[1-9][0-9]?(?:\.[a-z0-9]{1,12})?$/;
const META = '.retention.json';
/** Generated paths only; never dropped names, terminal controls, or a submit character. */
export function terminalDropPathText(paths: string[], shell: TerminalDropShell): string {
  const quoted = paths.map(p => {
    if (!p || hasTerminalDropControl(p)) return fail('terminal_drop_unsafe_host_path');
    if (shell === 'posix') return `'${p.replace(/'/g, `'\\''`)}'`;
    if (shell === 'powershell') return `'${p.replace(/'/g, "''")}'`;
    // cmd expands percent/delayed variables even in quotes. Do not turn a path into syntax.
    if (/["%!^&|<>$`]/.test(p)) return fail('terminal_drop_unsafe_host_path');
    return `"${p}"`;
  }).join(' ');
  if (!paths.length || quoted.length > 60 * 1024) return fail('terminal_drop_unsafe_host_path');
  return `\x1b[200~${quoted}\x1b[201~`;
}
interface Metadata { version: 1; bytes: number; expires: number; files: string[] }
/** Stable wall-time anchor for this process; clock corrections cannot shorten an active retention promise. */
function retentionClock(): () => number {
  const wall = Date.now(), elapsed = performance.now();
  return () => wall + Math.floor(Math.max(0, performance.now() - elapsed));
}
/** App-owned private staging; construction performs no I/O. Caller supplies only a host-owned root. */
export class TerminalDropTempStore implements TerminalDropStore {
  private tail: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly root: string, private readonly shell: TerminalDropShell, private readonly seenTtlMs: number, private readonly now: () => number = retentionClock()) {}
  private async locked<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.tail; let release!: () => void; this.tail = new Promise<void>(resolve => { release = resolve; });
    await previous; try { return await action(); } finally { release(); }
  }
  private privateDirectory(s: Stats) {
    if (!s.isDirectory() || s.isSymbolicLink() || typeof process.getuid === 'function' && (s.uid !== process.getuid() || (s.mode & 0o077))) fail('terminal_drop_storage_unavailable');
  }
  private async metadata(dir: string): Promise<Metadata> {
    const h = await fs.open(path.join(dir, META), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await h.stat(); if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) return fail('terminal_drop_storage_unavailable');
      const raw = JSON.parse(await h.readFile('utf8')) as Metadata;
      if (raw.version !== 1 || !Number.isSafeInteger(raw.bytes) || raw.bytes < 0 || raw.bytes > LIMIT.batchBytes || !Number.isSafeInteger(raw.expires)
        || !Array.isArray(raw.files) || !raw.files.length || raw.files.length > LIMIT.files || new Set(raw.files).size !== raw.files.length
        || raw.files.some(f => typeof f !== 'string' || !FILE.test(f))) return fail('terminal_drop_storage_unavailable');
      return raw;
    } finally { await h.close(); }
  }
  private async remove(dir: string, captured: string, names: string[]) {
    const current = await fs.lstat(dir).catch((): undefined => undefined); if (!current) return;
    this.privateDirectory(current); if (identity(current) !== captured) return fail('terminal_drop_storage_changed');
    for (const name of [...names, META, `${META}.next`]) {
      if (identity(await fs.lstat(dir)) !== captured) return fail('terminal_drop_storage_changed');
      await fs.unlink(path.join(dir, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await fs.rmdir(dir); // Never recursively remove unexpected entries or a replaced directory.
  }
  private async sweep() {
    let reserved = 0, records = 0, next = Infinity;
    for (const family of ['staging', 'retained']) {
      const base = path.join(this.root, family);
      const entries = await fs.readdir(base); if (entries.length > LIMIT.records) return fail('terminal_drop_storage_unavailable');
      for (const entry of entries) {
        if (!UUID.test(entry)) return fail('terminal_drop_storage_unavailable');
        const dir = path.join(base, entry), stat = await fs.lstat(dir); this.privateDirectory(stat);
        const names = await fs.readdir(dir);
        const orphanExpiry = stat.mtimeMs + (family === 'retained' ? LIMIT.retainedMs : this.seenTtlMs);
        if (!names.length) {
          if (orphanExpiry <= this.now()) await fs.rmdir(dir);
          else { records++; next = Math.min(next, orphanExpiry); }
          continue;
        }
        let meta: Metadata;
        try { meta = await this.metadata(dir); }
        catch (error) {
          // An interrupted manifest never recovers an admission. Only known private siblings can be reclaimed.
          if (names.every(n => FILE.test(n) || n === META || n === `${META}.next`) && orphanExpiry <= this.now()) {
            await this.remove(dir, identity(stat), names.filter(n => FILE.test(n))); continue;
          }
          if (orphanExpiry > this.now()) this.schedule(orphanExpiry);
          throw error;
        }
        const expires = Math.min(meta.expires, family === 'staging' ? orphanExpiry : Infinity);
        if (expires <= this.now()) await this.remove(dir, identity(stat), meta.files);
        else { reserved += meta.bytes; records++; next = Math.min(next, expires); }
      }
    }
    return { bytes: reserved, records, next };
  }
  private async ready() {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 }); this.privateDirectory(await fs.lstat(this.root));
    for (const family of ['staging', 'retained']) { const dir = path.join(this.root, family); await fs.mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; }); this.privateDirectory(await fs.lstat(dir)); }
  }
  private schedule(next: number) {
    clearTimeout(this.timer);
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => { void this.start().catch(() => { /* Unknown/unowned entries refuse cleanup, never recursive removal. */ }); }, Math.max(1, next - this.now()));
    this.timer.unref?.();
  }
  /** Called on host startup as well as lazily on upload; old admissions never recover. */
  async start(): Promise<void> { await this.locked(async () => { await this.ready(); this.schedule((await this.sweep()).next); }); }
  dispose() { clearTimeout(this.timer); }
  async create(operation: string, manifest: TerminalDropManifest): Promise<TerminalDropStage> {
    return this.locked(async () => {
      if (!UUID.test(operation)) return fail('terminal_drop_invalid_manifest');
      await this.ready();
      const total = manifest.files.reduce((n, f) => n + f.bytes, 0);
      const usage = await this.sweep();
      if (usage.bytes + total > LIMIT.reservedBytes || usage.records >= LIMIT.records) return fail('terminal_drop_busy');
      let dir = path.join(this.root, 'staging', operation);
      const published = path.join(this.root, 'retained', operation);
      // The untrusted basename never becomes terminal input or a host path.
      const names = manifest.files.map((f, i) => `file-${i + 1}${/\.([a-zA-Z0-9]{1,12})$/.exec(f.name)?.[0].toLowerCase() ?? ''}`);
      let paths = names.map(n => path.join(dir, n));
      const text = terminalDropPathText(names.map(n => path.join(published, n)), this.shell);
      await fs.mkdir(dir, { mode: 0o700 });
      const directory = await fs.lstat(dir); this.privateDirectory(directory); const captured = identity(directory);
      const meta: Metadata = { version: 1, bytes: total, expires: this.now() + this.seenTtlMs, files: names };
      const writeMeta = async (initial = false) => {
        const name = path.join(dir, initial ? META : `${META}.next`);
        await fs.writeFile(name, JSON.stringify(meta), { flag: initial ? 'wx' : 'w', mode: 0o600 });
        if (!initial) await fs.rename(name, path.join(dir, META));
      };
      const signatures: string[] = []; const offsets = names.map(() => 0);
      const directoryCurrent = () => { const stat = syncFs.lstatSync(dir); this.privateDirectory(stat); if (identity(stat) !== captured) fail('terminal_drop_storage_changed'); };
      try {
        await writeMeta(true); this.schedule(Math.min(usage.next, meta.expires));
        for (const file of paths) {
          const h = await fs.open(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { signatures.push(identity(await h.stat())); } finally { await h.close(); }
        }
      } catch (error) { await this.remove(dir, captured, names); throw error; }
      return {
        append: async (index, offset, bytes) => {
          directoryCurrent();
          if (!paths[index] || offset !== offsets[index] || offset + bytes.length > manifest.files[index].bytes) return fail('terminal_drop_invalid_chunk');
          const h = await fs.open(paths[index], constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = await h.stat(); if (!stat.isFile() || stat.nlink !== 1 || identity(stat) !== signatures[index] || stat.size !== offset) return fail('terminal_drop_storage_changed');
            let written = 0;
            while (written < bytes.length) { const { bytesWritten } = await h.write(bytes, written, bytes.length - written, offset + written); if (!bytesWritten) return fail('terminal_drop_storage_changed'); written += bytesWritten; }
            offsets[index] += written;
          } finally { await h.close(); }
        },
        finish: () => this.locked(async () => {
          const approved: string[] = [];
          for (let i = 0; i < paths.length; i++) {
            directoryCurrent(); const h = await fs.open(paths[i], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
              const before = await h.stat();
              if (!before.isFile() || before.nlink !== 1 || identity(before) !== signatures[i] || before.size !== manifest.files[i].bytes) return fail('terminal_drop_incomplete');
              const hash = createHash('sha256'), chunk = Buffer.alloc(LIMIT.chunkBytes); let offset = 0;
              while (offset < before.size) { const { bytesRead } = await h.read(chunk, 0, Math.min(chunk.length, before.size - offset), offset); if (!bytesRead) return fail('terminal_drop_incomplete'); hash.update(chunk.subarray(0, bytesRead)); offset += bytesRead; }
              if (hash.digest('hex') !== manifest.files[i].digest || version(await h.stat()) !== version(before)) return fail('terminal_drop_digest_mismatch');
              approved.push(version(before));
            } finally { await h.close(); }
          }
          meta.expires = this.now() + LIMIT.retainedMs; await writeMeta();
          directoryCurrent(); await fs.rename(dir, published); dir = published; paths = names.map(n => path.join(dir, n));
          this.schedule((await this.sweep()).next);
          return { text, check: () => {
            directoryCurrent();
            paths.forEach((file, i) => { const stat = syncFs.lstatSync(file); if (!stat.isFile() || stat.nlink !== 1 || version(stat) !== approved[i]) fail('terminal_drop_storage_changed'); });
          } };
        }),
        remove: () => this.locked(() => this.remove(dir, captured, names)),
      };
    });
  }
}
