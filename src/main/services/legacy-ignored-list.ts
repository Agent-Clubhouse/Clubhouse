/** Main-private streamed metadata selection. No contents, recursive ignored walk or lifecycle effects. */
import { createHash } from 'node:crypto';
import { LEGACY_IGNORED_LIST_LIMITS as LIMITS, LEGACY_IGNORED_LIST_REFUSAL, type LegacyIgnoredSummary } from '../../shared/legacy-patch-export';

export class LegacyIgnoredListError extends Error {
  readonly code = 'legacy_patch_ignored_classification_unavailable';
  constructor() { super(LEGACY_IGNORED_LIST_REFUSAL); }
}
const fail = (): never => { throw new LegacyIgnoredListError(); };
// Keep ordinary Unicode readable, but never let formatting controls visually
// reorder or split a path in the same-confirmation disclosure. Raw identities
// remain in the classifier/digest; these escapes are display text only.
const visible = (name: string) => JSON.stringify(name).slice(1, -1)
  .replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const notable = (name: string) => !name.includes('/') || /^(?:\.env.*|.*\.(?:pem|key|p12|sqlite)|id_.*|.*\.local\..*|(?:config|secrets)\..*|credentials.*)$/is.test(name.slice(name.lastIndexOf('/') + 1));
interface Ports {
  /** lstat metadata only, relative to the original host-resolved pinned root. Never follows a link or reads bytes. */
  inspect(name: string): Promise<{ folder: boolean; size: bigint }>;
  current(): void;
  now?(): number;
}

/** Consumes NUL-delimited --others --ignored --exclude-standard --directory output.
 * The process adapter must also kill a stalled producer at the same wall deadline.
 * Retained path sets are bounded by emitted entries, independently of preservation budgets. */
export class LegacyIgnoredList {
  private pending = Buffer.alloc(0);
  private readonly files = new Set<string>();
  private readonly folders = new Set<string>();
  private readonly digest = createHash('sha256');
  private readonly summary: LegacyIgnoredSummary = { files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 };
  private readonly started: number;
  private finished = false;
  constructor(private readonly ports: Ports) { this.started = this.now(); }
  private now() { return this.ports.now?.() ?? performance.now(); }
  private check() {
    this.ports.current(); const elapsed = this.now() - this.started;
    if (this.finished || elapsed < 0 || elapsed >= LIMITS.wallMs) fail();
  }
  async push(chunk: Uint8Array) {
    try { await this.consume(chunk); }
    catch (error) { this.finished = true; this.pending = Buffer.alloc(0); throw error; }
  }
  private async consume(chunk: Uint8Array) {
    this.check(); const bytes = Buffer.from(chunk);
    let start = 0;
    for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
      const record = this.pending.length ? Buffer.concat([this.pending, bytes.subarray(start, end)]) : bytes.subarray(start, end);
      this.pending = Buffer.alloc(0); start = end + 1;
      let raw: string;
      try { raw = new TextDecoder('utf-8', { fatal: true }).decode(record); } catch { fail(); }
      const folder = raw!.endsWith('/'), name = folder ? raw!.slice(0, -1) : raw!;
      if (!name || name.startsWith('/') || name.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
        || this.files.has(name) || this.folders.has(name) || this.files.size + this.folders.size >= LIMITS.entries) fail();
      this.check(); const stat = await this.ports.inspect(name); this.check();
      if (stat.folder !== folder || stat.size < 0n) fail();
      this.digest.update(record).update('\0').update(String(stat.size)).update('\0');
      if (folder) {
        this.folders.add(name); this.summary.folders++;
        if (this.summary.folderNames.length < LIMITS.folders) this.summary.folderNames.push(visible(raw!)); else this.summary.moreFolders++;
      } else {
        this.files.add(name); this.summary.files++;
        if (stat.size <= BigInt(LIMITS.namedFileBytes) && notable(name)) {
          if (this.summary.namedFiles.length < LIMITS.namedFiles) this.summary.namedFiles.push(visible(name)); else this.summary.moreNamedFiles++;
        } else this.summary.otherFiles++;
      }
    }
    this.pending = Buffer.concat([this.pending, bytes.subarray(start)]); this.check();
  }
  finish() {
    this.check();
    if (this.pending.length) { this.finished = true; fail(); }
    this.finished = true;
    const files = new Set(this.files), folders = new Set(this.folders);
    return { summary: structuredClone(this.summary), digest: this.digest.digest('hex'),
      /** Original root-relative names only. This capability never crosses IPC. */
      excludes(name: string) {
        if (files.has(name) || folders.has(name)) return true;
        for (let slash = name.indexOf('/'); slash !== -1; slash = name.indexOf('/', slash + 1)) if (folders.has(name.slice(0, slash))) return true;
        return false;
      },
    };
  }
}
