/**
 * Where deleted helpers' records go when they leave agents.json.
 *
 * A project's deleted helpers can outnumber its agents by far, and agents.json
 * is read, compared and written whole on every change. Their records move to
 * `<project>/.clubhouse/.local/deleted-helpers.jsonl`, one per line, only ever
 * added to. A record leaves agents.json only once it was read back from there.
 * Before a project's first move, agents.json is copied beside it as it was.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type { DurableAgentConfig } from '../../shared/types';
import { replaceFile } from '../util/atomic-file';
import { takeDisposedRows } from './agent-config';
import { appLog } from './log-service';

/** How long a deleted helper stays in agents.json, for its orchestrator's Helpers card. */
export const ARCHIVE_AFTER_MS = 7 * 24 * 60 * 60_000;

export interface ArchivedHelper {
  archivedAt: string;
  agent: DurableAgentConfig;
}

const localDir = (projectPath: string) => path.join(projectPath, '.clubhouse', '.local');
export const helperArchivePath = (projectPath: string): string => path.join(localDir(projectPath), 'deleted-helpers.jsonl');
/** agents.json as it was before the first record left it. */
export const agentsBeforeArchivePath = (projectPath: string): string => path.join(localDir(projectPath), 'agents-before-archive.json');

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await fsp.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    return null; // telemetry-exempt: nothing archived yet.
  }
}

/** Written after a line that a crash or a full disk cut short: that line's record never left agents.json. */
const CUT = '{"cut":true}';

function parseArchive(text: string): { entries: ArchivedHelper[]; whole: boolean } {
  const entries: ArchivedHelper[] = [];
  let whole = true;
  // From the end: whether what follows says that this line was never finished.
  let unfinished = true;
  for (const line of text.split('\n').reverse()) {
    if (!line || line === CUT) { unfinished = line === CUT; continue; }
    try {
      const entry = JSON.parse(line) as ArchivedHelper | null;
      if (typeof entry?.agent?.id === 'string' && entry.agent.id) { entries.push(entry); unfinished = false; continue; }
    } catch {
      // telemetry-exempt: told to the caller below, unless it is a line that was never finished.
    }
    if (!unfinished) whole = false;
    // Only a mark that was itself cut short says that the line before it was, too.
    unfinished = CUT.startsWith(line);
  }
  return { entries: entries.reverse(), whole };
}

/** A project's archived helpers; `whole` is false when a finished line can't be used. Throws when the file is there but can't be read. */
export async function readHelperArchive(projectPath: string): Promise<{ entries: ArchivedHelper[]; whole: boolean }> {
  return parseArchive(await readIfPresent(helperArchivePath(projectPath)) ?? '');
}

export interface ArchivedIds { ids: ReadonlySet<string>; sessionIds: ReadonlySet<string> }
const NO_IDS: ArchivedIds = { ids: new Set(), sessionIds: new Set() };
const idsRead = new Map<string, { stamp: string; found: ArchivedIds }>();

/**
 * The ids a project's archived helpers had, and their sessions'. Read after
 * agents.json, a helper is in one of the two. Throws when the archive can't be
 * read whole, so a caller that must know every helper refuses.
 */
export async function archivedHelperIds(projectPath: string): Promise<ArchivedIds> {
  const file = helperArchivePath(projectPath);
  let stamp: string;
  try {
    const stat = await fsp.stat(file);
    stamp = `${stat.ino} ${stat.size} ${stat.mtimeMs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    return NO_IDS; // telemetry-exempt: nothing archived yet.
  }
  const last = idsRead.get(file);
  if (last?.stamp === stamp) return last.found;
  const { entries, whole } = await readHelperArchive(projectPath);
  if (!whole) throw new Error('The archive of deleted helpers can’t be read completely');
  const found = {
    ids: new Set(entries.map(({ agent }) => agent.id)),
    sessionIds: new Set(entries.flatMap(({ agent }) => [agent.lastSessionId, ...(agent.sessionHistory ?? []).map((session) => session.sessionId)]).filter((id): id is string => !!id)),
  };
  idsRead.set(file, { stamp, found });
  return found;
}

const recordsIn = (text: string) => new Set(parseArchive(text).entries.map((entry) => JSON.stringify(entry.agent)));

async function saveRows(projectPath: string, rows: readonly DurableAgentConfig[]): Promise<void> {
  const file = helperArchivePath(projectPath);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const before = agentsBeforeArchivePath(projectPath);
  if (await readIfPresent(before) === null) {
    await replaceFile(before, await fsp.readFile(path.join(projectPath, '.clubhouse', 'agents.json'), 'utf-8'), 0o600);
  }
  const text = await readIfPresent(file) ?? '';
  const saved = recordsIn(text);
  const archivedAt = new Date().toISOString();
  // One that is there already, unchanged, isn't added again.
  const lines = rows.filter((agent) => !saved.has(JSON.stringify(agent))).map((agent) => `${JSON.stringify({ archivedAt, agent })}\n`);
  if (!lines.length) return;
  // Appended, so another Clubhouse adding at the same time loses nothing.
  const handle = await fsp.open(file, 'a', 0o600);
  try {
    await handle.appendFile((text && !text.endsWith('\n') ? `\n${CUT}\n` : '') + lines.join(''), 'utf-8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  const now = recordsIn(await fsp.readFile(file, 'utf-8'));
  if (!rows.every((agent) => now.has(JSON.stringify(agent)))) throw new Error('The archive of deleted helpers doesn’t hold what was written to it');
}

/**
 * Move deleted helpers out of a project's agents.json. Ids that aren't deleted
 * helpers there, or that changed meanwhile, are left alone. Returns the ids
 * moved. Throws, with every record still in agents.json, when saving fails.
 */
export async function archiveHelpers(projectPath: string, ids: Iterable<string>): Promise<string[]> {
  const moved = await takeDisposedRows(projectPath, new Set(ids), (rows) => saveRows(projectPath, rows));
  if (moved.length) appLog('core:agent-config', 'info', 'Archived deleted helpers', { meta: { projectPath, count: moved.length, archive: helperArchivePath(projectPath) } });
  return moved;
}

/** These agents, their orchestrators, and theirs in turn. */
function withOrchestrators(all: readonly DurableAgentConfig[], agents: DurableAgentConfig[]): Set<DurableAgentConfig> {
  const byId = new Map<string, DurableAgentConfig[]>();
  for (const agent of all) byId.set(agent.id, [...byId.get(agent.id) ?? [], agent]);
  const found = new Set<DurableAgentConfig>();
  const queue = [...agents];
  while (queue.length) {
    const agent = queue.pop()!;
    if (found.has(agent)) continue;
    found.add(agent);
    if (agent.parentAgentId) queue.push(...byId.get(agent.parentAgentId) ?? []);
  }
  return found;
}

/** The agents that aren't deleted, and every deleted one they still name as their orchestrator. `complete` as below. */
export function neededByLiveAgents(all: readonly DurableAgentConfig[], complete: boolean): Set<DurableAgentConfig> {
  return withOrchestrators(all, all.filter((agent) => !isDisposedAgent(agent) || (!complete && !!agent.orchestration)));
}

/**
 * The deleted helpers that may be archived, per project. One stays while a
 * record that stays names it as its orchestrator, in any project. `complete`:
 * every project could be read; if not, one that orchestrated stays too, as its
 * helpers may be in the project that couldn't.
 */
export function archivableHelpers(
  projects: readonly { projectPath: string; agents: readonly DurableAgentConfig[] }[], complete: boolean, now: number,
): Map<string, string[]> {
  const old = (agent: DurableAgentConfig) => isDisposedAgent(agent) && Date.parse(agent.disposedAt!) <= now - ARCHIVE_AFTER_MS;
  const all = projects.flatMap((project) => project.agents);
  const staying = withOrchestrators(all, all.filter((agent) => !old(agent) || (!complete && !!agent.orchestration)));
  return new Map(projects.map((project) => [project.projectPath, project.agents.filter((agent) => !staying.has(agent)).map((agent) => agent.id)] as const)
    .filter(([, ids]) => ids.length > 0));
}
