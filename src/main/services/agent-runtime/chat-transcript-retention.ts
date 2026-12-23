/**
 * How long the chats of deleted helpers are kept. Only for helpers whose
 * record was archived (disposed-helper-archive.ts), so never for an agent that
 * is still listed anywhere:
 *
 * - 30 days after the helper was deleted its transcripts are compressed into
 *   `agent-logs/chat-archive/<agent id>/`, one `.gz` per file. The originals go
 *   only once every compressed file was read back and matched.
 * - 90 days after, they are deleted.
 *
 * A chat with a file changed less than 30 days ago is left alone.
 */

import { createHash, type Hash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip, createGzip } from 'zlib';
import { errorText } from '../../../shared/error-text';
import { agentRegistry } from '../agent-registry';
import { appLog } from '../log-service';
import { chatTranscriptRoot, moveAgentTranscripts } from './chat-transcript';

const DAY = 24 * 60 * 60_000;
export const COMPRESS_AFTER_MS = 30 * DAY;
export const DELETE_AFTER_MS = 90 * DAY;
/** The names Clubhouse gives durable agents. Nothing else is touched. */
const HELPER_ID = /^durable_\d+_[a-z0-9]+$/;
/** Between two helpers, so a first run over hundreds of them stays in the background. */
const PAUSE_MS = 1_000;

export const chatArchiveRoot = (): string => path.join(path.dirname(chatTranscriptRoot()), 'chat-archive');

interface ChatFile { file: string; name: string; bytes: number; changedAt: number; mode: number }

/** Every file of the chat with its name in the archive, or undefined when it holds anything but files and folders. */
async function filesOf(folder: string | undefined, legacyLog: string | undefined): Promise<ChatFile[] | undefined> {
  const files: ChatFile[] = [];
  const add = async (file: string, name: string) => {
    const stat = await fsp.lstat(file);
    if (stat.isFile()) files.push({ file, name, bytes: stat.size, changedAt: stat.mtimeMs, mode: stat.mode & 0o777 });
    return stat.isFile();
  };
  if (folder) {
    for (const entry of await fsp.readdir(folder, { withFileTypes: true, recursive: true })) {
      if (entry.isDirectory()) continue;
      const file = path.join(entry.parentPath, entry.name);
      if (!await add(file, path.relative(folder, file))) return undefined;
    }
  }
  if (legacyLog && !await add(legacyLog, 'legacy-log.jsonl')) return undefined;
  return files;
}

const into = (hash: Hash) => new Writable({ write(chunk: Buffer, _encoding, done) { hash.update(chunk); done(); } });

/** Compress one file and prove that it can be read back. Returns the compressed size. */
async function compressFile(source: ChatFile, target: string): Promise<number> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const original = createHash('sha256'), readBack = createHash('sha256');
  await pipeline(
    fs.createReadStream(source.file),
    async function* (chunks: AsyncIterable<Buffer>) { for await (const chunk of chunks) { original.update(chunk); yield chunk; } },
    createGzip(),
    fs.createWriteStream(target, { flags: 'wx', mode: 0o600, flush: true }),
  );
  await pipeline(fs.createReadStream(target), createGunzip(), into(readBack));
  if (original.digest('hex') !== readBack.digest('hex')) throw new Error(`The compressed copy of ${source.name} doesn’t match`);
  await fsp.utimes(target, new Date(source.changedAt), new Date(source.changedAt));
  return (await fsp.stat(target)).size;
}

interface Totals { compressed: number; bytesBefore: number; bytesAfter: number; deleted: number; failed: number }

/** Compress one helper's chat and remove the original; false when it is left alone. */
async function compressChat(agentId: string, now: number, totals: Totals): Promise<boolean> {
  const target = path.join(chatArchiveRoot(), agentId);
  const partial = `${target}.partial`;
  let before = 0, after = 0;
  const moved = await moveAgentTranscripts(agentId, async (folder, legacyLog) => {
    const files = await filesOf(folder, legacyLog);
    if (!files?.length || agentRegistry.get(agentId) || files.some((file) => file.changedAt > now - COMPRESS_AFTER_MS)) return false;
    await fsp.rm(partial, { recursive: true, force: true });
    await fsp.mkdir(partial, { recursive: true });
    for (const file of files) {
      before += file.bytes;
      after += await compressFile(file, path.join(partial, `${file.name}.gz`));
    }
    // One is there when an earlier run stopped before it removed the originals.
    await fsp.rm(target, { recursive: true, force: true });
    await fsp.rename(partial, target);
    return true;
  });
  if (moved) { totals.compressed++; totals.bytesBefore += before; totals.bytesAfter += after; }
  return moved;
}

async function namesIn(folder: string): Promise<string[]> {
  try {
    return await fsp.readdir(folder);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; // telemetry-exempt: nothing there yet.
    throw err;
  }
}

/**
 * Compress or delete the chats of archived helpers that are due. `helpers`
 * gives when each was deleted; the caller leaves out every id that is still
 * listed somewhere. One at a time; one that fails is logged and tried next time.
 */
export async function retainArchivedChats(helpers: ReadonlyMap<string, number>, now = Date.now(), pauseMs = PAUSE_MS): Promise<Totals> {
  const totals: Totals = { compressed: 0, bytesBefore: 0, bytesAfter: 0, deleted: 0, failed: 0 };
  const chats = new Set((await namesIn(chatTranscriptRoot())).map((name) => name.replace(/\.jsonl$/, '')));
  const compressed = new Set(await namesIn(chatArchiveRoot()));
  for (const [agentId, deletedAt] of helpers) {
    // Not `>`, so that an unreadable time is never due.
    if (!HELPER_ID.test(agentId) || !(now - deletedAt >= COMPRESS_AFTER_MS)) continue;
    const old = now - deletedAt >= DELETE_AFTER_MS;
    if (!chats.has(agentId) && !(old && compressed.has(agentId))) continue;
    try {
      const done = !chats.has(agentId) || await compressChat(agentId, now, totals);
      if (done && old) {
        await fsp.rm(path.join(chatArchiveRoot(), agentId), { recursive: true, force: true });
        totals.deleted++;
      }
    } catch (err) {
      // telemetry-exempt: logged; the chat stays, and the next pass tries again.
      totals.failed++;
      appLog('core:chat', 'warn', 'Could not archive a deleted helper’s chat', { meta: { agentId, error: errorText(err) } });
    }
    await new Promise((resolve) => { setTimeout(resolve, pauseMs); });
  }
  if (totals.compressed || totals.deleted) appLog('core:chat', 'info', 'Archived the chats of deleted helpers', { meta: { ...totals } });
  return totals;
}
