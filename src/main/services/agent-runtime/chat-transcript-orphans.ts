/**
 * One-time removal of transcript folders left behind by agents that no longer
 * exist (#4485). It deletes conversation history, so it only ever removes a
 * folder when all of these hold:
 *
 * - every registered project's agents, the Dispatcher's and the finished quick
 *   agents could be read, or the whole run is skipped and tried next start;
 * - none of them lists the agent, and it isn't running;
 * - the folder is named for a durable or quick agent and holds nothing but
 *   transcript files;
 * - every folder its sessions recorded running in can be read and has an
 *   agents.json that doesn't list it. A project removed from Clubhouse keeps
 *   its agents on disk, and development builds share this profile but not the
 *   project list, so "in no registered project" alone doesn't mean gone.
 *
 * Anything that can't be told is kept.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { isMediaRef } from '../../../shared/chat';
import { peekDurableConfigs } from '../agent-config';
import { agentRegistry } from '../agent-registry';
import { getDispatcherFolders } from '../dispatcher/dispatcher-paths';
import { getFinishedQuickAgents, isFinishedQuickAgentsReady } from '../finished-quick-agents-store';
import { appLog } from '../log-service';
import { peekProjectsChecked } from '../project-store';
import { chatTranscriptRoot, removeOrphanTranscripts } from './chat-transcript';

/** Long enough for projects to load and a window to hand over its lists. */
const SWEEP_DELAY_MS = 3 * 60_000;
/** The names Clubhouse gives durable and quick agents. Other folders are never touched. */
const AGENT_FOLDER = /^(?:durable|quick)_\d+_[a-z0-9]+$/;
/** How far into a session file to look for where it ran. */
const HEAD_BYTES = 256 * 1024;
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
 * The agent ids saved in a folder's agents.json; undefined when that can't be
 * told. `file` is false for a readable folder with neither it nor its backup.
 */
async function savedAgents(folder: string): Promise<{ ids: string[]; file: boolean } | undefined> {
  const primary = path.join(folder, '.clubhouse', 'agents.json');
  try {
    if (!(await fsp.stat(folder)).isDirectory()) return undefined;
    let raw: string;
    try {
      raw = await fsp.readFile(primary, 'utf-8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return undefined;
      // A backup without its primary doesn't say who exists now.
      try { await fsp.lstat(`${primary}.bak`); return undefined; }
      catch (backupError) {
        // telemetry-exempt: no backup either means the folder has no agents.
        return errorCode(backupError) === 'ENOENT' ? { ids: [], file: false } : undefined;
      }
    }
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return undefined;
    const ids = rows.map((row) => (row as { id?: unknown } | null)?.id);
    return ids.every((id): id is string => typeof id === 'string' && id.length > 0) ? { ids, file: true } : undefined;
  } catch {
    // telemetry-exempt: the caller keeps everything it can't check, and logs why.
    return undefined;
  }
}

/** Every agent that still exists, or why that can't be told. */
async function existingAgents(): Promise<{ ids: Set<string> } | { reason: string; projectId?: string }> {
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
  return { ids };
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

/** The folder a session says it ran in, from the start of its file. */
async function sessionCwd(file: string): Promise<string | undefined> {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    for (const line of buffer.toString('utf-8', 0, bytesRead).split('\n')) {
      if (!line.includes('"session_started"')) continue;
      try {
        const event = JSON.parse(line) as { type?: unknown; data?: { cwd?: unknown } };
        if (event.type === 'session_started' && typeof event.data?.cwd === 'string') return event.data.cwd;
      } catch {
        // telemetry-exempt: a torn or cut-off line says nothing.
      }
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Whether the places the agent ran in say it is gone. A worktree's agent is
 * saved in the project above it; an agent without one runs in its project.
 */
async function confirmedGone(candidate: Candidate, read: (folder: string) => ReturnType<typeof savedAgents>): Promise<boolean> {
  const cwds = new Set<string>();
  try {
    for (const file of candidate.sessionFiles) {
      const cwd = await sessionCwd(file);
      if (cwd !== undefined) cwds.add(cwd);
    }
  } catch {
    // telemetry-exempt: a session that can't be read keeps its folder.
    return false;
  }
  if (!cwds.size) return false;
  for (const cwd of cwds) {
    if (!path.isAbsolute(cwd)) return false;
    const project = /^(.*)[\\/]\.clubhouse[\\/]agents[\\/][^\\/]+/.exec(cwd)?.[1];
    const home = await read(project ?? cwd);
    if (!home?.file || home.ids.includes(candidate.agentId)) return false;
    // A project registered inside another agent's worktree keeps its own list.
    if (project !== undefined) {
      const own = await read(cwd);
      if (own?.ids.includes(candidate.agentId)) return false;
    }
  }
  return true;
}

async function writeMarker(content: Record<string, unknown>): Promise<void> {
  const temp = `${markerPath()}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(content), 'utf-8');
  await fsp.rename(temp, markerPath());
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
    const candidate = await inspect(agentId);
    if (candidate && await confirmedGone(candidate, read)) orphans.push(candidate);
    else unconfirmed++;
  }
  const foundBytes = orphans.reduce((sum, orphan) => sum + orphan.bytes, 0);
  appLog('core:chat', 'info', 'Removing chat transcripts of agents that no longer exist', {
    meta: { count: orphans.length, bytes: foundBytes, keptUnconfirmed: unconfirmed },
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
