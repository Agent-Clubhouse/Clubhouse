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
import { chatTranscriptRoot } from './agent-runtime/chat-transcript';

export interface AgentOwnedFile {
  /** Replaces the file. Throws instead of writing through a link, or over a file that isn't plainly ours. */
  write(agentId: string, payload: string): Promise<void>;
  /** What it says, or null when it is missing, too large or unsafe. */
  read(agentId: string): Promise<string | null>;
  /** Removes it, if `matches` accepts what it says. Does nothing when it is missing or unsafe. */
  remove(agentId: string, matches?: (contents: string) => boolean): Promise<void>;
}

interface VerifiedDirChain {
  dir: string;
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

function chainSegmentsForAgent(agentId: string): { userData: string; segments: string[] } | null {
  if (!isSafeAgentId(agentId)) return null;
  const userData = path.resolve(app.getPath('userData'));
  const transcriptRoot = path.resolve(chatTranscriptRoot());
  const rel = path.relative(userData, transcriptRoot);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const rootParts = rel ? rel.split(path.sep).filter(Boolean) : [];
  return { userData, segments: [...rootParts, segment(agentId)] };
}

async function verifyOwnedDirChain(agentId: string, createMissing: boolean): Promise<VerifiedDirChain | null> {
  const spec = chainSegmentsForAgent(agentId);
  if (!spec) {
    if (createMissing) throw new Error('Unsafe agent ID or transcript root');
    return null;
  }

  let trustedRoot: string;
  try {
    trustedRoot = await fsp.realpath(spec.userData);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && createMissing) {
      await fsp.mkdir(spec.userData, { recursive: true, mode: 0o700 });
      trustedRoot = await fsp.realpath(spec.userData);
    } else if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    } else {
      throw err;
    }
  }

  const rootStat = await fsp.lstat(trustedRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !isOwnedByCurrentUser(rootStat)) {
    if (createMissing) throw new Error('Refusing unsafe userData directory');
    return null;
  }

  const entries: Array<{ path: string; stat: fs.BigIntStats }> = [{ path: trustedRoot, stat: rootStat }];
  let current = trustedRoot;
  for (const part of spec.segments) {
    current = path.join(current, part);
    let st: fs.BigIntStats;
    try {
      st = await fsp.lstat(current, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!createMissing) return null;
        try {
          await fsp.mkdir(current, { mode: 0o700 });
        } catch (mkdirErr) {
          if ((mkdirErr as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirErr;
        }
        st = await fsp.lstat(current, { bigint: true });
      } else {
        throw err;
      }
    }
    if (!st.isDirectory() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) {
      if (createMissing) throw new Error('Refusing symlinked or unsafe parent directory');
      return null;
    }
    entries.push({ path: current, stat: st });
  }

  if (await fsp.realpath(current) !== current) {
    if (createMissing) throw new Error('Refusing redirected agent directory');
    return null;
  }

  return { dir: current, entries };
}

async function assertDirChainUnchanged(chain: VerifiedDirChain): Promise<void> {
  for (const entry of chain.entries) {
    const st = await fsp.lstat(entry.path, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink() || !isOwnedByCurrentUser(st) || !sameInode(st, entry.stat)) {
      throw new Error('Parent directory chain changed during an agent file operation');
    }
  }
}

async function syncDirectoryBestEffort(dir: string, expectedStat: fs.BigIntStats): Promise<void> {
  if (process.platform === 'win32') return;
  let dirHandle: fsp.FileHandle | undefined;
  try {
    dirHandle = await fsp.open(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const st = await dirHandle.stat({ bigint: true });
    if (sameInode(st, expectedStat)) await dirHandle.sync();
  } catch {
    // telemetry-exempt: directory fsync is best-effort on filesystems that disallow it.
  } finally {
    await dirHandle?.close().catch((): void => undefined);
  }
}

/** `what` names the file in errors. */
export function agentOwnedFile(name: string, what: string, maxBytes: number): AgentOwnedFile {
  function assertOwnedRegularFile(lst: fs.BigIntStats, fst: fs.BigIntStats): void {
    if (!lst.isFile() || lst.isSymbolicLink() || !fst.isFile()) throw new Error(`Refusing non-regular ${what} file`);
    if (!sameInode(lst, fst)) throw new Error(`The ${what} file changed during the check`);
    if (lst.nlink !== 1n || fst.nlink !== 1n) throw new Error(`Refusing hard-linked ${what} file`);
    if (!isOwnedByCurrentUser(lst) || !isOwnedByCurrentUser(fst)) throw new Error(`Refusing ${what} file not owned by current user`);
  }

  /** Runs with the file open and known to be ours. Null when it is missing or unsafe. */
  async function withFile<T>(agentId: string, run: (open: { chain: VerifiedDirChain; file: string; stat: fs.BigIntStats; contents(): Promise<string | null>; close(): Promise<void> }) => Promise<T>): Promise<T | null> {
    let handle: fsp.FileHandle | undefined;
    try {
      const chain = await verifyOwnedDirChain(agentId, false);
      if (!chain) return null;
      const file = path.join(chain.dir, name);
      const opened = handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      const [lst, stat] = await Promise.all([fsp.lstat(file, { bigint: true }), opened.stat({ bigint: true })]);
      assertOwnedRegularFile(lst, stat);
      await assertDirChainUnchanged(chain);
      return await run({
        chain, file, stat,
        contents: async () => stat.size > BigInt(maxBytes) ? null : opened.readFile('utf8'),
        close: async () => { await opened.close(); handle = undefined; },
      });
    } catch {
      // telemetry-exempt: a missing, unreadable or unsafe file is the same as none.
      return null;
    } finally {
      await handle?.close().catch((): void => undefined);
    }
  }

  return {
    read: (agentId) => withFile(agentId, ({ contents }) => contents()),

    async remove(agentId, matches) {
      await withFile(agentId, async ({ chain, file, stat, contents, close }) => {
        if (matches) {
          const text = await contents();
          if (text === null || !matches(text)) return;
        }
        await close();
        assertOwnedRegularFile(await fsp.lstat(file, { bigint: true }), stat);
        await assertDirChainUnchanged(chain);
        await fsp.unlink(file);
        await syncDirectoryBestEffort(chain.dir, chain.entries[chain.entries.length - 1].stat);
      });
    },

    async write(agentId, payload) {
      const chain = await verifyOwnedDirChain(agentId, true);
      if (!chain) throw new Error(`Could not verify owned directory for ${what}`);
      const file = path.join(chain.dir, name);
      try {
        const existing = await fsp.lstat(file, { bigint: true });
        if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1n || !isOwnedByCurrentUser(existing)) {
          throw new Error(`Refusing unsafe existing ${what} destination`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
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
        await assertDirChainUnchanged(chain);
        const tmpLinkStat = await fsp.lstat(tmp, { bigint: true });
        assertOwnedRegularFile(tmpLinkStat, tmpStat);
        await handle.close();
        handle = undefined;

        await fsp.rename(tmp, file);
        renamed = true;
        await syncDirectoryBestEffort(chain.dir, chain.entries[chain.entries.length - 1].stat);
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
