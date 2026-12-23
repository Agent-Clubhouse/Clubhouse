import { randomUUID } from 'crypto';
import * as fsp from 'fs/promises';

/** Opens a file, hands it to `work`, and closes it whatever happens. */
export async function withOpenFile<T>(file: string, flags: string, work: (handle: fsp.FileHandle) => Promise<T>): Promise<T> {
  const handle = await fsp.open(file, flags);
  try { return await work(handle); } finally { await handle.close(); }
}

/** The bytes from `start` to `end`, or as many as one read gives. */
export async function readAt(handle: fsp.FileHandle, start: number, end: number): Promise<Buffer> {
  const buf = Buffer.alloc(Math.max(0, end - start));
  const { bytesRead } = await handle.read(buf, 0, buf.length, start);
  return buf.subarray(0, bytesRead);
}

/** Run around a write another computer asked for: `beforeCommit` throws once the request may no longer write. */
export interface CommitFence {
  beforeCommit: () => void;
  onCommitted?: () => void;
}

/** Writes a file under a temporary name and moves it into place, checking the fence before each step. */
export async function writeFenced(file: string, data: Uint8Array, commit?: CommitFence, mode?: number): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    commit?.beforeCommit();
    await fsp.writeFile(temp, data, { mode });
    if (mode !== undefined) await fsp.chmod(temp, mode).catch((): void => undefined);
    commit?.beforeCommit();
    await fsp.rename(temp, file);
    renamed = true;
    commit?.onCommitted?.();
  } finally {
    // The first failure is the one to report.
    if (!renamed) await fsp.rm(temp, { force: true }).catch((): void => undefined);
  }
}

/**
 * Writes a file and flushes it to disk before returning. On macOS,
 * FileHandle.sync() already issues F_FULLFSYNC: libuv's fsync falls back to
 * F_BARRIERFSYNC, then fsync(), only when the filesystem rejects it.
 */
export function writeDurable(file: string, content: string): Promise<void> {
  return withOpenFile(file, 'w', async (handle) => {
    await handle.writeFile(content, 'utf-8');
    await handle.sync();
  });
}
