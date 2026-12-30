/**
 * A small private file per agent, kept in Clubhouse's own data folder beside the agent's transcripts
 * and never in its worktree. Another program running as this user could put a link in the way, so
 * every parent folder is checked, writes go through an exclusive temp file and a rename, and the
 * file that was opened is checked against the one on disk before it is trusted or removed.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { app } from 'electron';
import { orIfMissing } from '../util/missing-file';
import { chatTranscriptRoot } from './agent-runtime/chat-transcript';

// Rollback alone needs the final metadata change and a live-custody check
// in one event-loop turn. All preparation and directory syncing stay async.
export type FileCommit = (apply: () => void) => void;

export class JournalPublicationError extends Error {
  constructor(cause: unknown) {
    super('Could not confirm journal publication');
    Object.defineProperty(this, 'cause', { value: cause, configurable: true, writable: true });
  }
}

export interface AgentOwnedFile {
  /** Never writes through links. Supply expected contents (null for absence)
   * to recheck the destination after preparing the replacement. */
  write(agentId: string, payload: string, commit?: FileCommit, expected?: string | null): Promise<void>;
  /** Missing files return null. Strict reads throw on unreadable, oversized or unsafe files. */
  read(agentId: string, options?: { strict?: boolean; durable?: boolean }): Promise<string | null>;
  /** Removes it if `matches` accepts. Strict removal reports errors other than a missing file. */
  remove(agentId: string, matches?: (contents: string) => boolean, options?: { strict?: boolean; commit?: FileCommit }): Promise<void>;
}

interface VerifiedDirChain {
  dir: string;
  configuredRoot: string;
  entries: Array<{ path: string; stat: fs.BigIntStats }>;
}

export function isSafeAgentId(agentId: string): boolean {
  return !!agentId && agentId !== '.' && agentId !== '..' && !/[\\/\0]/.test(agentId);
}

function segment(id: string): string {
  return encodeURIComponent(id).replace(/\./g, '%2E');
}

function isOwnedByCurrentUser(st: fs.BigIntStats): boolean {
  if (typeof process.getuid !== 'function') return true;
  return st.uid === BigInt(process.getuid());
}

function sameInode(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameFileSnapshot(a: fs.BigIntStats, b: fs.BigIntStats, expectedCtime = b.ctimeNs): boolean {
  return sameInode(a, b) && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid
    && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === expectedCtime;
}

async function assertMissingRoot(root: string): Promise<void> {
  // A missing suffix can sit below a valid alias (for example /tmp).
  // Resolve the nearest existing prefix, including any symlink itself.
  let prefix = root;
  while (!(await orIfMissing(fsp.lstat(prefix, { bigint: true }), null))) {
    const parent = path.dirname(prefix);
    if (prefix === parent) throw new Error('Could not witness missing userData root');
    prefix = parent;
  }
  const canonical = await fsp.realpath(prefix);
  if (!(await fsp.lstat(canonical)).isDirectory()) throw new Error('Refusing unsafe userData ancestor');
  if (prefix === root) throw new Error('userData root appeared during the check');
  const firstMissing = path.relative(prefix, root).split(path.sep)[0];
  if (await orIfMissing(fsp.lstat(path.join(canonical, firstMissing), { bigint: true }), null)
    || await fsp.realpath(prefix) !== canonical) throw new Error('userData root changed during the check');
}

function chainSegmentsForAgent(agentId: string): { userData: string; segments: string[] } | null {
  if (!isSafeAgentId(agentId)) return null;
  const userData = path.resolve(app.getPath('userData'));
  const transcriptRoot = path.resolve(chatTranscriptRoot());
  const rel = path.relative(userData, transcriptRoot);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const rootParts = rel ? rel.split(path.sep).filter(Boolean) : [];
  return { userData, segments: [...rootParts, segment(agentId)] };
}

async function verifyOwnedDirChain(agentId: string, createMissing: boolean, strict = false): Promise<VerifiedDirChain | null> {
  const refuse = (why: string): null => {
    if (createMissing || strict) throw new Error(why);
    return null;
  };
  const spec = chainSegmentsForAgent(agentId);
  if (!spec) return refuse('Unsafe agent ID or transcript root');

  let trustedRoot = await orIfMissing(fsp.realpath(spec.userData), null);
  if (trustedRoot === null) {
    if (strict) {
      await assertMissingRoot(spec.userData);
      if (createMissing) throw new Error('Missing trusted userData directory');
    }
    if (!createMissing) return null;
    await fsp.mkdir(spec.userData, { recursive: true, mode: 0o700 });
    trustedRoot = await fsp.realpath(spec.userData);
  }

  const rootStat = await fsp.lstat(trustedRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !isOwnedByCurrentUser(rootStat)) return refuse('Refusing unsafe userData directory');

  const entries: Array<{ path: string; stat: fs.BigIntStats }> = [{ path: trustedRoot, stat: rootStat }];
  let current = trustedRoot;
  for (const part of spec.segments) {
    current = path.join(current, part);
    let st = await orIfMissing(fsp.lstat(current, { bigint: true }), null);
    if (!st) {
      if (!createMissing) {
        if (strict) await assertDirChainUnchanged(entries, spec.userData);
        return null;
      }
      try {
        await fsp.mkdir(current, { mode: 0o700 });
      } catch (mkdirErr) {
        if ((mkdirErr as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirErr;
      }
      st = await fsp.lstat(current, { bigint: true });
    }
    if (!st.isDirectory() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) return refuse('Refusing symlinked or unsafe parent directory');
    entries.push({ path: current, stat: st });
  }

  if (await fsp.realpath(current) !== current) return refuse('Refusing redirected agent directory');

  return { dir: current, entries, configuredRoot: spec.userData };
}

async function assertDirChainUnchanged(entries: VerifiedDirChain['entries'], configuredRoot?: string): Promise<void> {
  if (configuredRoot !== undefined && await fsp.realpath(configuredRoot) !== entries[0].path) {
    throw new Error('userData root changed during an agent file operation');
  }
  for (const entry of entries) {
    const st = await fsp.lstat(entry.path, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink() || !isOwnedByCurrentUser(st) || !sameInode(st, entry.stat)) {
      throw new Error('Parent directory chain changed during an agent file operation');
    }
  }
}

async function syncDirectory(dir: string, expectedStat: fs.BigIntStats): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fsp.open(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isDirectory() || !isOwnedByCurrentUser(st) || !sameInode(st, expectedStat)) {
      throw new Error('Directory changed before flush');
    }
    await handle.sync();
  } finally {
    await handle.close().catch((): void => undefined);
  }
}

async function syncDirectoryBestEffort(dir: string, expectedStat: fs.BigIntStats): Promise<void> {
  try {
    await syncDirectory(dir, expectedStat);
  } catch {
    // telemetry-exempt: directory fsync is best-effort for ordinary agent files.
  }
}

async function syncJournalDirectories(chain: VerifiedDirChain): Promise<void> {
  // Flush from the journal outward. Each parent must persist the child
  // entry, including directories left visible by an interrupted operation.
  await assertDirChainUnchanged(chain.entries, chain.configuredRoot);
  for (const entry of [...chain.entries].reverse()) await syncDirectory(entry.path, entry.stat);
  await assertDirChainUnchanged(chain.entries, chain.configuredRoot);
}

/** `what` names the file in errors. */
export function agentOwnedFile(
  name: string, what: string, maxBytes: number, options?: { privateJournal: boolean },
): AgentOwnedFile {
  const journal = options?.privateJournal;

  async function readJournal(handle: fsp.FileHandle, stat: fs.BigIntStats) {
    const size = Number(stat.size);
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('Journal changed while reading');
    // Preserve a BOM as data so re-encoding always reproduces the original bytes.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  }

  function assertUnchanged(file: string, expected: fs.BigIntStats | null) {
    const actual = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!expected && !actual) return;
    if (!actual || !expected || !sameFileSnapshot(actual, expected)) {
      throw new Error('Journal destination changed before commit');
    }
  }

  function assertOwnedRegularFile(lst: fs.BigIntStats, fst: fs.BigIntStats): void {
    if (!lst.isFile() || lst.isSymbolicLink() || !fst.isFile()) throw new Error(`Refusing non-regular ${what} file`);
    if (!sameInode(lst, fst)) throw new Error(`The ${what} file changed during the check`);
    if (lst.nlink !== 1n || fst.nlink !== 1n) throw new Error(`Refusing hard-linked ${what} file`);
    if (!isOwnedByCurrentUser(lst) || !isOwnedByCurrentUser(fst)) throw new Error(`Refusing ${what} file not owned by current user`);
  }

  /** Strict callers distinguish a missing file from an unsafe or unreadable one. */
  async function withFile<T>(agentId: string, run: (open: { chain: VerifiedDirChain; file: string; stat: fs.BigIntStats; contents(): Promise<string | null>; close(): Promise<void> }) => Promise<T>, strict = false, durable = false): Promise<T | null> {
    let handle: fsp.FileHandle | undefined;
    try {
      const chain = await verifyOwnedDirChain(agentId, false, strict);
      if (!chain) return null;
      const file = path.join(chain.dir, name);
      // A dangling link can give ENOENT on open. Witness the leaf without
      // following links so strict callers can distinguish absence from a failed open.
      const initial = strict ? await orIfMissing(fsp.lstat(file, { bigint: true }), null) : null;
      if (strict && !initial) {
        await assertDirChainUnchanged(chain.entries, chain.configuredRoot);
        return null;
      }
      if (initial) assertOwnedRegularFile(initial, initial);
      const opening = fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      const opened = await (strict ? opening : orIfMissing(opening, null));
      if (!opened) return null;
      handle = opened;
      const [lst, stat] = await Promise.all([fsp.lstat(file, { bigint: true }), opened.stat({ bigint: true })]);
      if (initial && (!sameFileSnapshot(initial, stat) || !sameFileSnapshot(lst, stat))) throw new Error(`The ${what} file changed during the check`);
      assertOwnedRegularFile(lst, stat);
      if (journal && process.platform !== 'win32' && (stat.mode & 0o077n) !== 0n) {
        throw new Error('Refusing non-private journal file');
      }
      if (strict && stat.size > BigInt(maxBytes)) throw new Error(`Oversized ${what} file`);
      await assertDirChainUnchanged(chain.entries, strict ? chain.configuredRoot : undefined);
      return await run({
        chain, file, stat,
        contents: async () => {
          if (stat.size > BigInt(maxBytes)) return null;
          const contents = await (journal ? readJournal(opened, stat) : opened.readFile('utf8'));
          if (durable) {
            if (process.platform !== 'win32') await opened.sync();
            await syncJournalDirectories(chain);
          } else if (strict) await assertDirChainUnchanged(chain.entries, chain.configuredRoot);
          if (strict) {
            const after = await opened.stat({ bigint: true });
            const leaf = await fsp.lstat(file, { bigint: true });
            if (!sameFileSnapshot(stat, after) || !sameFileSnapshot(stat, leaf)) {
              throw new Error(`The ${what} file changed while reading`);
            }
          }
          return contents;
        },
        close: async () => { await opened.close(); handle = undefined; },
      });
    } catch (error) {
      if (strict) throw error;
      // Best-effort readers treat unreadable files as absent.
      return null;
    } finally {
      await handle?.close().catch((): void => undefined);
    }
  }

  return {
    read: (agentId, options) => {
      const durable = journal && options?.durable;
      return withFile(agentId, ({ contents }) => contents(), durable || options?.strict, durable);
    },

    async remove(agentId, matches, options) {
      await withFile(agentId, async ({ chain, file, stat, contents, close }) => {
        if (matches) {
          const text = await contents();
          if (text === null || !matches(text)) return;
        }
        await close();
        assertOwnedRegularFile(await fsp.lstat(file, { bigint: true }), stat);
        await assertDirChainUnchanged(chain.entries);
        const apply = () => {
          if (journal) assertUnchanged(file, stat);
          fs.unlinkSync(file);
        };
        if (options?.commit) options.commit(apply);
        else if (journal) apply();
        else await fsp.unlink(file);
        if (journal) {
          await syncJournalDirectories(chain);
          assertUnchanged(file, null);
        } else await syncDirectoryBestEffort(chain.dir, chain.entries[chain.entries.length - 1].stat);
      }, options?.strict);
    },

    async write(agentId, payload, commit, expected) {
      const chain = await verifyOwnedDirChain(agentId, true, journal);
      if (!chain) throw new Error(`Could not verify owned directory for ${what}`);
      const file = path.join(chain.dir, name);
      const existing = await orIfMissing(fsp.lstat(file, { bigint: true }), null);
      if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1n || !isOwnedByCurrentUser(existing))) {
        throw new Error(`Refusing unsafe existing ${what} destination`);
      }

      const tmp = path.join(chain.dir, `${name}.${process.pid}.${crypto.randomBytes(12).toString('hex')}.tmp`);
      let handle: fsp.FileHandle | undefined;
      let tmpStat: fs.BigIntStats | undefined;
      let renamed = false;
      try {
        const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
        handle = await fsp.open(tmp, flags, 0o600);
        tmpStat = await handle.stat({ bigint: true });
        if (!tmpStat.isFile() || tmpStat.nlink !== 1n || !isOwnedByCurrentUser(tmpStat)) {
          throw new Error('Refusing unexpected temp file descriptor');
        }
        if (process.platform !== 'win32') await handle.chmod(0o600);
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
        const stagedStat = journal ? await handle.stat({ bigint: true }) : tmpStat;
        await assertDirChainUnchanged(chain.entries, journal ? chain.configuredRoot : undefined);
        const tmpLinkStat = await fsp.lstat(tmp, { bigint: true });
        assertOwnedRegularFile(tmpLinkStat, stagedStat);
        if (journal && !sameFileSnapshot(tmpLinkStat, stagedStat)) throw new Error('Journal temp file changed before commit');
        await handle.close();
        handle = undefined;

        if (expected !== undefined) {
          const snapshot = await withFile(agentId, async open => {
            if (await open.contents() !== expected) throw new Error('Journal contents changed before commit');
            return open.stat;
          }, true);
          if (!snapshot && expected !== null) throw new Error('Missing journal destination');
          await assertDirChainUnchanged(chain.entries, journal ? chain.configuredRoot : undefined);
          const apply = () => {
            assertUnchanged(tmp, tmpLinkStat);
            assertUnchanged(file, snapshot);
            fs.renameSync(tmp, file);
            renamed = true;
          };
          if (commit) commit(apply);
          else apply();
        } else if (commit) commit(() => { fs.renameSync(tmp, file); renamed = true; });
        else {
          await fsp.rename(tmp, file);
          renamed = true;
        }
        if (journal) {
          if (!renamed) throw new Error('Journal commit did not publish');
          try {
            const published = await fsp.lstat(file, { bigint: true });
            assertOwnedRegularFile(published, stagedStat);
            // Rename may change ctime. All other staged attributes still agree.
            if (!sameFileSnapshot(published, stagedStat, published.ctimeNs)) {
              throw new Error('Journal changed during publication');
            }
            await syncJournalDirectories(chain);
            assertUnchanged(file, published);
          } catch (cause) {
            throw new JournalPublicationError(cause);
          }
        } else await syncDirectoryBestEffort(chain.dir, chain.entries[chain.entries.length - 1].stat);
      } finally {
        if (handle) await handle.close().catch((): void => undefined);
        if (!renamed && tmpStat) {
          try {
            const cur = await fsp.lstat(tmp, { bigint: true });
            if (cur.isFile() && !cur.isSymbolicLink() && cur.nlink === 1n && sameInode(cur, tmpStat)) {
              await fsp.unlink(tmp);
            }
          } catch {
            // telemetry-exempt: temp cleanup best-effort.
          }
        }
      }
    },
  };
}
