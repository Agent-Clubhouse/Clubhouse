import { replaceFile } from '../../util/atomic-file';
/**
 * One-time removal of transcript folders left behind by agents that no longer
 * exist (#4485). It deletes conversation history, so it only ever removes a
 * folder when all of these hold:
 *
 * - every registered project's agents, the Dispatcher's and the finished quick
 *   agents could be read, or the whole run is skipped and tried next start;
 * - for a quick agent, the finished lists are also known to be whole;
 * - none of them lists the agent, and it isn't running;
 * - the folder is named for a durable or quick agent and holds nothing but
 *   transcript files;
 * - every session file and the legacy log can be read to the end, and every
 *   folder they record running in confirms it: the project there can be read
 *   and has an agents.json that doesn't list it. A project removed from
 *   Clubhouse keeps its agents on disk, and development builds share this
 *   profile but not the project list, so "in no registered project" alone
 *   doesn't mean gone.
 *
 * Anything that can't be told is kept.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { StringDecoder } from 'string_decoder';
import { createGunzip } from 'zlib';
import { app } from 'electron';
import { isMediaRef } from '../../../shared/chat';
import { peekDurableConfigs } from '../agent-config';
import { agentRegistry } from '../agent-registry';
import { getDispatcherFolders } from '../dispatcher/dispatcher-paths';
import { readHelperArchive } from '../disposed-helper-archive';
import { getFinishedQuickAgents, isFinishedQuickAgentsReady, wholeFinishedQuickAgentIds } from '../finished-quick-agents-store';
import { appLog } from '../log-service';
import { peekProjectsChecked } from '../project-store';
import { chatTranscriptRoot, removeOrphanTranscripts, transcriptPath } from './chat-transcript';

/** Long enough for projects to load and a window to hand over its lists. */
const SWEEP_DELAY_MS = 3 * 60_000;
/** The names Clubhouse gives durable and quick agents. Other folders are never touched. */
const AGENT_FOLDER = /^(?:durable|quick)_\d+_[a-z0-9]+$/;
/** How much of a session file is read at a time. */
const READ_BYTES = 256 * 1024;
/** Agent ids per log line, so a long list isn't cut short. */
const IDS_PER_LINE = 100;

export type OrphanSweepResult =
  | { status: 'already_done' }
  | { status: 'nothing_to_check' }
  | { status: 'skipped'; reason: string }
  | { status: 'ran'; removed: string[]; removedBytes: number; failed: number; unconfirmed: number };

interface Candidate { agentId: string; bytes: number; sessionFiles: string[] }

function markerPath(): string {
  return path.join(app.getPath('userData'), 'chat-transcript-cleanup.json');
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/**
 * Whether nothing is at `target`, below `from`. A link on the way that leads
 * nowhere, or anything that can't be checked, is not nothing.
 */
async function isAbsent(from: string, target: string): Promise<boolean> {
  let current = from;
  for (const part of path.relative(from, target).split(path.sep)) {
    current = path.join(current, part);
    let link: boolean;
    try {
      link = (await fsp.lstat(current)).isSymbolicLink();
    } catch (error) {
      // telemetry-exempt: only a missing entry is absent.
      return errorCode(error) === 'ENOENT';
    }
    if (link) {
      try {
        await fsp.stat(current);
      } catch {
        // telemetry-exempt: where it leads can't be checked.
        return false;
      }
    }
  }
  return false;
}

/**
 * The agent ids saved in a folder's agents.json (`listed`), and with them the
 * deleted helpers that were archived from it (`ids`); undefined when that can't
 * be told. `file` is false for a readable folder with neither agents.json nor
 * its backup.
 */
export async function savedAgents(folder: string): Promise<{ ids: string[]; listed: string[]; file: boolean } | undefined> {
  const primary = path.join(folder, '.clubhouse', 'agents.json');
  try {
    if (!(await fsp.stat(folder)).isDirectory()) return undefined;
    let raw: string | null = null;
    try {
      raw = await fsp.readFile(primary, 'utf-8');
    } catch (error) {
      // telemetry-exempt: unreadable or ambiguous saved-agent evidence keeps transcripts intact.
      if (errorCode(error) !== 'ENOENT') return undefined;
      // No agents only when neither file is there: a backup without its
      // primary doesn't say who exists now.
      if (!await isAbsent(folder, primary) || !await isAbsent(folder, `${primary}.bak`)) return undefined;
    }
    const rows: unknown = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(rows)) return undefined;
    // After agents.json: a record is in the archive before it leaves that file.
    const archive = await readHelperArchive(folder);
    if (!archive.whole) return undefined;
    const listed = rows.map((row) => (row as { id?: unknown } | null)?.id);
    if (!listed.every((id): id is string => typeof id === 'string' && id.length > 0)) return undefined;
    return { listed, ids: [...listed, ...archive.entries.map((entry) => entry.agent.id)], file: raw !== null };
  } catch {
    // telemetry-exempt: the caller keeps everything it can't check, and logs why.
    return undefined;
  }
}

/** Every agent that still exists, or why that can't be told. */
async function existingAgents(): Promise<{ ids: Set<string>; quickWhole: boolean } | { reason: string; projectId?: string }> {
  const registry = await peekProjectsChecked({ strict: true });
  if (!registry.readable) return { reason: 'project list unreadable' };
  const ids = new Set<string>();
  for (const project of registry.projects) {
    const saved = await savedAgents(project.path);
    if (!saved) return { reason: 'project agents unreadable', projectId: project.id };
    // The loaded copy too: it may hold an agent that isn't written yet.
    for (const id of [...saved.ids, ...(await peekDurableConfigs(project.path)).map((agent) => agent.id)]) ids.add(id);
  }
  for (const folder of getDispatcherFolders()) {
    try { await fsp.lstat(folder); }
    catch (error) {
      // telemetry-exempt: a Dispatcher that was never set up has no folder.
      if (errorCode(error) === 'ENOENT') continue;
      return { reason: 'Dispatcher agents unreadable' };
    }
    const saved = await savedAgents(folder);
    if (!saved) return { reason: 'Dispatcher agents unreadable' };
    for (const id of saved.ids) ids.add(id);
  }
  const finished = getFinishedQuickAgents();
  if (!isFinishedQuickAgentsReady()) return { reason: 'finished quick agents not loaded' };
  for (const list of Object.values(finished)) for (const record of list) ids.add(record.id);
  const whole = await wholeFinishedQuickAgentIds();
  for (const id of whole ?? []) ids.add(id);
  return { ids, quickWhole: whole !== undefined };
}

/** The folder as a candidate, when it holds transcript files and nothing else. */
async function inspect(agentId: string): Promise<Candidate | undefined> {
  const dir = path.join(chatTranscriptRoot(), agentId);
  const candidate: Candidate = { agentId, bytes: 0, sessionFiles: [] };
  const add = async (file: string) => { candidate.bytes += (await fsp.lstat(file)).size; };
  try {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name === 'media') {
        for (const image of await fsp.readdir(file, { withFileTypes: true })) {
          if (!image.isFile() || !(image.name.endsWith('.tmp') || image.name === '.DS_Store' || isMediaRef(image.name))) return undefined;
          await add(path.join(file, image.name));
        }
        continue;
      }
      if (!entry.isFile()) return undefined;
      if (entry.name.endsWith('.jsonl')) candidate.sessionFiles.push(file);
      else if (!['index.json', 'index.json.tmp', '.DS_Store'].includes(entry.name)) return undefined;
      await add(file);
    }
  } catch {
    // telemetry-exempt: a folder that can't be listed is kept.
    return undefined;
  }
  return candidate;
}

/**
 * Every folder a transcript file says it ran in, from the whole file. Undefined
 * when that can't be proved: a line that isn't whole, or a session start
 * without its folder. Throws when the file can't be read to its end.
 */
async function recordedCwds(file: string): Promise<string[] | undefined> {
  const cwds: string[] = [];
  const take = (line: string): boolean => {
    if (!line.trim()) return true;
    let event: { type?: unknown; data?: { cwd?: unknown } } | null;
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      // telemetry-exempt: a torn line may have been a session start.
      return false;
    }
    if (event?.type !== 'session_started') return true;
    if (typeof event.data?.cwd !== 'string') return false;
    cwds.push(event.data.cwd);
    return true;
  };
  const decoder = new StringDecoder('utf-8');
  /** The pieces of a line still being read. */
  let pieces: string[] = [];
  const read = async (chunks: AsyncIterable<Buffer>): Promise<boolean> => {
    for await (const chunk of chunks) {
      const lines = decoder.write(chunk).split('\n');
      const rest = lines.pop()!;
      for (const line of lines) {
        pieces.push(line);
        if (!take(pieces.join(''))) return false;
        pieces = [];
      }
      pieces.push(rest);
    }
    pieces.push(decoder.end());
    return take(pieces.join(''));
  };
  const source = fs.createReadStream(file, { highWaterMark: READ_BYTES });
  // An archived chat (chat-transcript-retention.ts) is read as it is.
  const whole = file.endsWith('.gz') ? await pipeline(source, createGunzip(), read) : await pipeline(source, read);
  return whole ? cwds : undefined;
}

/** Every folder the agent ran in, or undefined when that can't be proved. */
async function ranIn(sessionFiles: readonly string[], legacy: string): Promise<Set<string> | undefined> {
  const cwds = new Set<string>();
  try {
    for (const file of sessionFiles) {
      const found = await recordedCwds(file);
      if (!found?.length) return undefined;
      for (const cwd of found) cwds.add(cwd);
    }
    // The log from before sessions had their own files may name other folders.
    if (!await isAbsent(path.dirname(legacy), legacy)) {
      const found = (await fsp.lstat(legacy)).isFile() ? await recordedCwds(legacy) : undefined;
      if (!found) return undefined;
      for (const cwd of found) cwds.add(cwd);
    }
  } catch {
    // telemetry-exempt: a transcript that can't be read keeps its folder.
    return undefined;
  }
  return cwds.size ? cwds : undefined;
}

/**
 * Whether the places the agent ran in say it is gone. A worktree's agent is
 * saved in the project above it; an agent without one runs in its project.
 * `legacy` needn't be there. `read` gives the ids that say it isn't gone.
 */
export async function confirmedGone(
  agentId: string, sessionFiles: readonly string[], legacy: string,
  read: (folder: string) => Promise<{ ids: readonly string[]; file: boolean } | undefined>,
): Promise<boolean> {
  const cwds = await ranIn(sessionFiles, legacy);
  if (!cwds) return false;
  for (const cwd of cwds) {
    if (!path.isAbsolute(cwd)) return false;
    const project = /^(.*)[\\/]\.clubhouse[\\/]agents[\\/][^\\/]+/.exec(cwd)?.[1];
    const home = await read(project ?? cwd);
    if (!home?.file || home.ids.includes(agentId)) return false;
    // A project registered inside another agent's worktree keeps its own list.
    // A removed worktree has none; one that is there must be readable.
    if (project !== undefined && !await isAbsent(project, cwd)) {
      const own = await read(cwd);
      if (!own || own.ids.includes(agentId)) return false;
    }
  }
  return true;
}

async function writeMarker(content: Record<string, unknown>): Promise<void> {
  await replaceFile(markerPath(), JSON.stringify(content), undefined);
}

/** Run the cleanup, unless it has already completed for this profile. */
export async function sweepOrphanChatTranscripts(): Promise<OrphanSweepResult> {
  try {
    await fsp.lstat(markerPath());
    return { status: 'already_done' };
  } catch (error) {
    // telemetry-exempt: only a missing record means it hasn't run.
    if (errorCode(error) !== 'ENOENT') return { status: 'skipped', reason: 'completion record unreadable' };
  }
  let names: string[];
  try {
    // Listed before the agents are read: an agent is saved before its folder
    // exists, so one made meanwhile is either listed with it or not at all.
    names = (await fsp.readdir(chatTranscriptRoot(), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && AGENT_FOLDER.test(entry.name)).map((entry) => entry.name);
  } catch (error) {
    // telemetry-exempt: no transcripts yet; anything else is retried next start.
    return errorCode(error) === 'ENOENT' ? { status: 'nothing_to_check' } : { status: 'skipped', reason: 'transcript folder unreadable' };
  }
  const existing = await existingAgents();
  if ('reason' in existing) {
    appLog('core:chat', 'warn', 'Skipped the cleanup of deleted agents\' chat transcripts; it will be tried at the next start', {
      meta: { reason: existing.reason, ...(existing.projectId !== undefined && { projectId: existing.projectId }) },
    });
    return { status: 'skipped', reason: existing.reason };
  }
  const reads = new Map<string, ReturnType<typeof savedAgents>>();
  const read = (folder: string) => {
    let result = reads.get(folder);
    if (!result) reads.set(folder, result = savedAgents(folder));
    return result;
  };
  const orphans: Candidate[] = [];
  let unconfirmed = 0;
  for (const agentId of names) {
    if (existing.ids.has(agentId) || agentRegistry.get(agentId)) continue;
    // Only the finished lists could still name a quick agent.
    if (!existing.quickWhole && agentId.startsWith('quick_')) { unconfirmed++; continue; }
    const candidate = await inspect(agentId);
    if (candidate && await confirmedGone(agentId, candidate.sessionFiles, transcriptPath(agentId), read)) orphans.push(candidate);
    else unconfirmed++;
  }
  const foundBytes = orphans.reduce((sum, orphan) => sum + orphan.bytes, 0);
  appLog('core:chat', 'info', 'Removing chat transcripts of agents that no longer exist', {
    meta: { count: orphans.length, bytes: foundBytes, keptUnconfirmed: unconfirmed, ...(!existing.quickWhole && { keptQuickAgents: 'finished lists not whole' }) },
  });
  for (let start = 0; start < orphans.length; start += IDS_PER_LINE) {
    appLog('core:chat', 'info', 'Chat transcripts to remove', {
      meta: { agentIds: orphans.slice(start, start + IDS_PER_LINE).map((orphan) => orphan.agentId) },
    });
  }
  const removed: string[] = [];
  let removedBytes = 0;
  let failed = 0;
  for (const orphan of orphans) {
    // Started since the agents were read.
    if (agentRegistry.get(orphan.agentId)) continue;
    // Reading transcripts takes a while: the finished lists are read again, and
    // a quick agent is removed only if they are still whole and don't name it.
    if (orphan.agentId.startsWith('quick_') && (await wholeFinishedQuickAgentIds())?.has(orphan.agentId) !== false) continue;
    try {
      if (!await removeOrphanTranscripts(orphan.agentId)) continue;
      removed.push(orphan.agentId);
      removedBytes += orphan.bytes;
    } catch (error) {
      // telemetry-exempt: logged; the next start tries again.
      failed++;
      appLog('core:chat', 'warn', 'Could not remove a deleted agent\'s chat transcripts', { meta: { agentId: orphan.agentId, error: error instanceof Error ? error.message : String(error) } });
    }
  }
  appLog('core:chat', 'info', 'Removed chat transcripts of agents that no longer exist', {
    meta: { count: removed.length, bytes: removedBytes, failed, keptUnconfirmed: unconfirmed },
  });
  if (!failed) await writeMarker({ version: 1, completedAt: Date.now(), removedBytes, removed });
  return { status: 'ran', removed, removedBytes, failed, unconfirmed };
}

/** Run the cleanup once startup has settled. */
export function scheduleOrphanTranscriptSweep(delayMs = SWEEP_DELAY_MS): void {
  const timer = setTimeout(() => {
    void sweepOrphanChatTranscripts().catch((error: unknown) => {
      // telemetry-exempt: logged; without a completion record the next start tries again.
      appLog('core:chat', 'warn', 'Cleanup of deleted agents\' chat transcripts failed', { meta: { error: error instanceof Error ? error.message : String(error) } });
    });
  }, delayMs);
  timer.unref?.();
}
