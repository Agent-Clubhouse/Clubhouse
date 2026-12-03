import { app } from 'electron';
import * as fs from 'fs/promises';
import * as path from 'path';
import { appLog } from '../../log-service';
import { createMessageFile } from './message-file';

export const MESSAGE_FILE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MESSAGE_FILE_BUDGET_BYTES = 256 * 1024 * 1024;
export const MESSAGE_FILE_SWEEP_MS = 60 * 60 * 1000;
export const MESSAGE_FILE_RETENTION_DESCRIPTION = '30 days, subject to a 256 MiB delivery storage budget';
export const messageFileStoreRoot = (): string => path.join(app.getPath('userData'), 'message-deliveries');

/** Recognize a missing delivery without retaining an unbounded tombstone database.
 * Call only after a missing-file result: live files share this namespace.
 */
export function isExpiredMessageFile(candidate: string): boolean {
  const relative = path.relative(messageFileStoreRoot(), candidate);
  const parts = relative.split(path.sep);
  return parts.length === 2 && /^clubhouse-a2a-\d+-[\w-]+$/.test(parts[0]) && /^[\da-f-]+\.md$/i.test(parts[1]);
}

/** Sweep only delivery files; unrelated entries and symlinks are left alone. */
export async function cleanupMessageFiles(root = messageFileStoreRoot(), now = Date.now(), reserveBytes = 0): Promise<void> {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const entries = await fs.readdir(root, { withFileTypes: true });
  const files: Array<{ file: string; created: number; size: number }> = [];
  for (const entry of entries) {
    const match = /^clubhouse-a2a-(\d+)-[\w-]+$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const directory = path.join(root, entry.name);
    for (const child of await fs.readdir(directory, { withFileTypes: true })) {
      if (!child.isFile() || !/^[\da-f-]+\.md$/i.test(child.name)) continue;
      const file = path.join(directory, child.name);
      const stat = await fs.lstat(file);
      files.push({ file, created: Number(match[1]), size: stat.size });
    }
    await fs.rmdir(directory).catch(() => {});
  }
  files.sort((a, b) => a.created - b.created);
  let total = files.reduce((sum, file) => sum + file.size, reserveBytes);
  for (const file of files) {
    if (now - file.created < MESSAGE_FILE_RETENTION_MS && total <= MESSAGE_FILE_BUDGET_BYTES) continue;
    await fs.unlink(file.file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await fs.rmdir(path.dirname(file.file)).catch(() => {});
    total -= file.size;
  }
}

// Serialize writes and sweeps so concurrent deliveries cannot exceed the budget.
let pending: Promise<unknown> = Promise.resolve();
function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.catch(() => {});
  return result;
}
export function storeMessageFile(content: string): Promise<string> {
  return serialize(async () => {
    const size = Buffer.byteLength(content, 'utf8');
    if (size > MESSAGE_FILE_BUDGET_BYTES) throw new Error('Delivery exceeds the 256 MiB storage budget');
    const root = messageFileStoreRoot();
    await cleanupMessageFiles(root, Date.now(), size);
    return createMessageFile(content, root);
  });
}

let timer: ReturnType<typeof setInterval> | undefined;
export function startMessageFileCleanup(): void {
  if (timer) return;
  const sweep = () => { void serialize(() => cleanupMessageFiles()).catch((error) => {
    appLog('core:message-deliveries', 'warn', 'Delivery cleanup failed', { meta: { error: String(error) } });
  }); };
  sweep();
  timer = setInterval(sweep, MESSAGE_FILE_SWEEP_MS);
  timer.unref?.();
}
