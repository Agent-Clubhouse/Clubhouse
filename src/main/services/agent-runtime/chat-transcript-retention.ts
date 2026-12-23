/**
 * How long the chats of deleted helpers are kept. Only for helpers whose
 * record was archived (disposed-helper-archive.ts), and only while no project
 * lists the helper and every folder it ran in confirms that:
 *
 * - 30 days after the helper was deleted its transcripts are compressed into
 *   `agent-logs/chat-archive/<agent id>/`, one `.gz` per file. The originals go
 *   only once every compressed file was read back and matched.
 * - 90 days after, they are deleted.
 *
 * An archive appears whole, by a rename, and is never replaced: an original
 * that it doesn't hold stays. A chat with a file changed less than 30 days ago
 * is left alone, and so is anything that can't be told.
 */

import { createHash, randomUUID, type Hash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip, createGzip } from 'zlib';
import { errorText } from '../../../shared/error-text';
import { agentRegistry } from '../agent-registry';
import { appLog } from '../log-service';
import { chatTranscriptRoot, moveAgentTranscripts, syncDirectory, transcriptPath } from './chat-transcript';
import { confirmedGone, savedAgents } from './chat-transcript-orphans';

const DAY = 24 * 60 * 60_000;
export const COMPRESS_AFTER_MS = 30 * DAY;
export const DELETE_AFTER_MS = 90 * DAY;
/** The names Clubhouse gives durable agents. Nothing else is touched. */
const HELPER_ID = /^durable_\d+_[a-z0-9]+$/;
/** What a run was still writing or removing when it stopped. */
const UNFINISHED = /\.(?:partial|removed)-[0-9a-f-]{36}$/;
/** Between two helpers, so a first run over hundreds of them stays in the background. */
const PAUSE_MS = 1_000;
const LEGACY_LOG = 'legacy-log.jsonl';
const INDEX = 'index.json';

export const chatArchiveRoot = (): string => path.join(path.dirname(chatTranscriptRoot()), 'chat-archive');

interface ChatFile { file: string; name: string; bytes: number; changedAt: number }

/** Every file of the chat with its name in the archive, or undefined when it holds anything but files and folders. */
async function filesOf(folder: string | undefined, legacyLog: string | undefined): Promise<ChatFile[] | undefined> {
  const files: ChatFile[] = [];
  const add = async (file: string, name: string) => {
    const stat = await fsp.lstat(file);
    if (stat.isFile()) files.push({ file, name, bytes: stat.size, changedAt: stat.mtimeMs });
    return stat.isFile();
  };
  if (folder) {
    for (const entry of await fsp.readdir(folder, { withFileTypes: true, recursive: true })) {
      if (entry.isDirectory()) continue;
      const file = path.join(entry.parentPath, entry.name);
      if (!await add(file, path.relative(folder, file))) return undefined;
    }
  }
  if (legacyLog && !await add(legacyLog, LEGACY_LOG)) return undefined;
  return files;
}

const into = (hash: Hash) => new Writable({ write(chunk: Buffer, _encoding, done) { hash.update(chunk); done(); } });

async function hashOfCompressed(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), createGunzip(), into(hash));
  return hash.digest('hex');
}

/** Compress one file and prove that it can be read back. Returns the compressed size. */
async function compressFile(source: ChatFile, target: string): Promise<number> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const original = createHash('sha256');
  await pipeline(
    fs.createReadStream(source.file),
    async function* (chunks: AsyncIterable<Buffer>) { for await (const chunk of chunks) { original.update(chunk); yield chunk; } },
    createGzip(),
    fs.createWriteStream(target, { flags: 'wx', mode: 0o600, flush: true }),
  );
  if (original.digest('hex') !== await hashOfCompressed(target)) throw new Error(`The compressed copy of ${source.name} doesn’t match`);
  await fsp.utimes(target, new Date(source.changedAt), new Date(source.changedAt));
  return (await fsp.stat(target)).size;
}

/** Whether the archive holds this file as it is now. */
async function isArchived(source: ChatFile, archive: string): Promise<boolean> {
  const copy = path.join(archive, `${source.name}.gz`);
  if (!await isThere(copy)) return false;
  const original = createHash('sha256');
  await pipeline(fs.createReadStream(source.file), into(original));
  return original.digest('hex') === await hashOfCompressed(copy);
}

async function isThere(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false; // telemetry-exempt: that is the answer.
    throw err;
  }
}

/** Whether every folder the transcripts in `files` ran in can be read and doesn't list the agent. */
function goneWhereItRan(agentId: string, files: readonly string[], legacyLog: string): Promise<boolean> {
  const sessions = files.filter((file) => /\.jsonl(?:\.gz)?$/.test(file) && file !== legacyLog);
  return confirmedGone(agentId, sessions, legacyLog, async (folder) => {
    const saved = await savedAgents(folder);
    return saved && { ids: saved.listed, file: saved.file };
  });
}

async function archiveSaysGone(agentId: string): Promise<boolean> {
  const archive = path.join(chatArchiveRoot(), agentId);
  const files = (await fsp.readdir(archive)).map((name) => path.join(archive, name));
  return goneWhereItRan(agentId, files, path.join(archive, `${LEGACY_LOG}.gz`));
}

interface Totals { compressed: number; bytesBefore: number; bytesAfter: number; deleted: number; failed: number }
/** Whether no project lists the helper now, all of them read completely. */
type IsUnlisted = (agentId: string) => Promise<boolean>;

/** Compress one helper's chat and remove the original; false when it is left alone. */
async function compressChat(agentId: string, isUnlisted: IsUnlisted, now: number, totals: Totals): Promise<boolean> {
  const archive = path.join(chatArchiveRoot(), agentId);
  const partial = `${archive}.partial-${randomUUID()}`;
  return moveAgentTranscripts(agentId, async (folder, legacyLog) => {
    const files = await filesOf(folder, legacyLog);
    if (!files?.length || files.some((file) => file.changedAt > now - COMPRESS_AFTER_MS)) return false;
    /** Asked last, right before anything goes: comparing takes a while. */
    const mayGo = async () => {
      const same = JSON.stringify(await filesOf(folder, legacyLog)) === JSON.stringify(files);
      return same && await isUnlisted(agentId) && !agentRegistry.get(agentId);
    };
    if (!await mayGo()) return false;
    // Reading a chat that has gone leaves an index of nothing.
    if (files.every((file) => file.name === INDEX)) return true;

    if (await isThere(archive)) {
      if (!await archiveSaysGone(agentId)) return false;
      // A run stopped while it removed the originals. What is left must be in there, but for the index: reading what is left makes a new one.
      for (const file of files) {
        if (file.name === INDEX || await isArchived(file, archive)) continue;
        appLog('core:chat', 'warn', 'Kept a deleted helper’s chat: its archive doesn’t hold all of it', { meta: { agentId, file: file.name } });
        return false;
      }
      return mayGo();
    }

    if (!await goneWhereItRan(agentId, files.map((file) => file.file), transcriptPath(agentId))) return false;
    let before = 0, after = 0;
    try {
      const folders = new Set([partial]);
      await fsp.mkdir(partial, { recursive: true });
      for (const file of files) {
        const target = path.join(partial, `${file.name}.gz`);
        before += file.bytes;
        after += await compressFile(file, target);
        folders.add(path.dirname(target));
      }
      for (const made of folders) await syncDirectory(made);
      if (!await mayGo()) return false;
      // Fails when another Clubhouse was faster; the next pass compares with what that one made.
      await fsp.rename(partial, archive);
    } finally {
      await fsp.rm(partial, { recursive: true, force: true });
    }
    await syncDirectory(chatArchiveRoot());
    totals.compressed++; totals.bytesBefore += before; totals.bytesAfter += after;
    return true;
  });
}

/** Delete one helper's archived chat; false when it is left alone. */
async function deleteArchive(agentId: string, isUnlisted: IsUnlisted): Promise<boolean> {
  if (!await archiveSaysGone(agentId) || !await isUnlisted(agentId) || agentRegistry.get(agentId)) return false;
  // Renamed first, so that a run that stops here never leaves half of it under its name.
  const archive = path.join(chatArchiveRoot(), agentId);
  const removed = `${archive}.removed-${randomUUID()}`;
  await fsp.rename(archive, removed);
  await fsp.rm(removed, { recursive: true, force: true, maxRetries: 3 });
  return true;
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
 * gives when each was deleted, for those no project lists; `isUnlisted` says
 * whether that is still so. One at a time; one that fails is logged and tried
 * next time.
 */
export async function retainArchivedChats(
  helpers: ReadonlyMap<string, number>, isUnlisted: IsUnlisted, now = Date.now(), pauseMs = PAUSE_MS,
): Promise<Totals> {
  const totals: Totals = { compressed: 0, bytesBefore: 0, bytesAfter: 0, deleted: 0, failed: 0 };
  const chats = new Set((await namesIn(chatTranscriptRoot())).map((name) => name.replace(/\.jsonl$/, '')));
  for (const name of await namesIn(chatArchiveRoot())) {
    if (!UNFINISHED.test(name)) continue;
    const left = path.join(chatArchiveRoot(), name);
    try {
      // Not one that another Clubhouse on this computer is writing.
      if ((await fsp.lstat(left)).mtimeMs < now - DAY) await fsp.rm(left, { recursive: true, force: true });
    } catch (err) {
      // telemetry-exempt: logged; the next pass tries again.
      appLog('core:chat', 'warn', 'Could not remove what an earlier run left of a deleted helper’s chat', { meta: { name, error: errorText(err) } });
    }
  }
  for (const [agentId, deletedAt] of helpers) {
    // Not `>`, so that an unreadable time is never due.
    if (!HELPER_ID.test(agentId) || !(now - deletedAt >= COMPRESS_AFTER_MS)) continue;
    const old = now - deletedAt >= DELETE_AFTER_MS;
    const archive = path.join(chatArchiveRoot(), agentId);
    try {
      if (!chats.has(agentId) && !(old && await isThere(archive))) continue;
      const done = !chats.has(agentId) || await compressChat(agentId, isUnlisted, now, totals);
      if (done && old && await isThere(archive) && await deleteArchive(agentId, isUnlisted)) totals.deleted++;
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
