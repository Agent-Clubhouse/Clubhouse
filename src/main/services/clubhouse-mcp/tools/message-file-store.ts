import { every } from '../../timing';
import { app } from 'electron';
import * as fs from 'fs/promises';
import * as path from 'path';
import { appLog } from '../../log-service';
import { createMessageFile } from './message-file';
import { sameExactFileIdentity, type ExactFileIdentity } from '../../../util/exact-file-identity';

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

type DirectoryIdentity = ExactFileIdentity;

async function directoryIdentity(directory: string): Promise<DirectoryIdentity | undefined> {
  const stat = await fs.lstat(directory, { bigint: true }).catch((error: NodeJS.ErrnoException): undefined => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  return stat?.isDirectory() && !stat.isSymbolicLink() && sameExactFileIdentity(stat, stat) ? { dev: stat.dev, ino: stat.ino } : undefined;
}

async function unchanged(directory: string, expected: DirectoryIdentity): Promise<boolean> {
  const current = await directoryIdentity(directory);
  return sameExactFileIdentity(current, expected);
}

async function verifiedRoot(root: string): Promise<DirectoryIdentity> {
  // Never accept an existing link, including Windows directory junctions.
  const existing = await fs.lstat(root).catch((error: NodeJS.ErrnoException): undefined => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!existing) await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const identity = await directoryIdentity(root);
  if (!identity) throw new Error('Delivery storage is not a private directory');
  return identity;
}

/** Sweep only delivery files whose root and directory identities remain unchanged. */
export async function cleanupMessageFiles(root = messageFileStoreRoot(), now = Date.now(), reserveBytes = 0): Promise<void> {
  const rootIdentity = await verifiedRoot(root);
  if (!await unchanged(root, rootIdentity)) throw new Error('Delivery storage changed');
  const entries = await fs.readdir(root, { withFileTypes: true });
  const files: Array<{ file: string; directory: string; identity: DirectoryIdentity; created: number; size: number }> = [];
  for (const entry of entries) {
    const match = /^clubhouse-a2a-(\d+)-[\w-]+$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const directory = path.join(root, entry.name);
    if (!await unchanged(root, rootIdentity)) throw new Error('Delivery storage changed');
    const identity = await directoryIdentity(directory);
    if (!identity || !await unchanged(directory, identity) || !await unchanged(root, rootIdentity)) continue;
    const children = await fs.readdir(directory, { withFileTypes: true });
    for (const child of children) {
      if (!child.isFile() || !/^[\da-f-]+\.md$/i.test(child.name)) continue;
      if (!await unchanged(directory, identity) || !await unchanged(root, rootIdentity)) break;
      const file = path.join(directory, child.name);
      const stat = await fs.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink()) files.push({ file, directory, identity, created: Number(match[1]), size: stat.size });
    }
    if (!children.length && await unchanged(directory, identity) && await unchanged(root, rootIdentity)) {
      await fs.rmdir(directory).catch(() => {});
    }
  }
  files.sort((a, b) => a.created - b.created);
  let total = files.reduce((sum, file) => sum + file.size, reserveBytes);
  for (const file of files) {
    if (now - file.created < MESSAGE_FILE_RETENTION_MS && total <= MESSAGE_FILE_BUDGET_BYTES) continue;
    if (!await unchanged(file.directory, file.identity) || !await unchanged(root, rootIdentity)) throw new Error('Delivery storage changed');
    await fs.unlink(file.file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (await unchanged(file.directory, file.identity) && await unchanged(root, rootIdentity)) {
      await fs.rmdir(file.directory).catch(() => {});
    }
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
    const identity = await verifiedRoot(root);
    await cleanupMessageFiles(root, Date.now(), size);
    const checkRoot = async () => {
      if (!await unchanged(root, identity)) throw new Error('Delivery storage changed');
    };
    await checkRoot();
    return createMessageFile(content, root, checkRoot);
  });
}

let timer: ReturnType<typeof every> | undefined;
export function startMessageFileCleanup(): void {
  if (timer) return;
  const sweep = () => { void serialize(() => cleanupMessageFiles()).catch((error) => {
    appLog('core:message-deliveries', 'warn', 'Delivery cleanup failed', { meta: { error: String(error) } });
  }); };
  app.on?.('will-quit', stopMessageFileCleanup);
  sweep();
  timer = every(sweep, MESSAGE_FILE_SWEEP_MS);
  timer.start();
}

/** Stop new sweeps and wait for any queued storage operation to finish. */
export async function stopMessageFileCleanup(): Promise<void> {
  if (timer) timer.stop();
  timer = undefined;
  app.removeListener?.('will-quit', stopMessageFileCleanup);
  await pending;
}
