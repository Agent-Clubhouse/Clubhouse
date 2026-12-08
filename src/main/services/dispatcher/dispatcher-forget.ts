/**
 * Forget everything (#3046): Settings › Dispatcher's reset, behind a
 * confirmation. The Dispatcher's memory goes and starts over empty.
 *
 * What goes:
 * - `memory/` (index, agent pages, timeline, topics), made again with a fresh index;
 * - the old `notes/` folder, if it was never sorted into memory, and every
 *   `notes-archive` the sorting left (#3038): both are memory from before;
 * - news held for the next check-in (dispatcher-news), so a check-in can't
 *   bring back what was forgotten;
 * - the live voice call journal, so crash recovery can't bring it back either.
 *
 * What stays: the Dispatcher's agents and their ids, connections and links,
 * permissions, Actions and subscriptions, Behavior, and its conversation.
 * Clear chat (#3043) is the separate way to start the conversation over.
 *
 * Both instructions files are written again so the memory index they carry is
 * the empty one. An agent's card lived on its memory page, so the next
 * card sync asks it again (#3041).
 */
import { createHash } from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { appLog } from '../log-service';
import { getDispatcherMemoryPath, getDispatcherNotesPath } from './dispatcher-paths';
import { ensureMemoryLayout, memoryAccessPath } from './dispatcher-memory';
import { listNotesArchives } from './dispatcher-memory-migration';
import { clearHeldNews, heldNews } from './dispatcher-news';
import { refreshDispatcherInstructions } from './dispatcher-service';
import { callJournalPath, forgetCallJournal } from './dispatcher-voice-call-log';
import type { ForgetEverythingResult } from '../../../shared/dispatcher-settings-page';

export interface ForgetDeps {
  memoryPath?: () => string;
  notesPath?: () => string;
  listArchives?: () => Promise<string[]>;
  ensureLayout?: (root: string) => Promise<unknown>;
  clearHeld?: () => number;
  heldNews?: () => readonly unknown[];
  refreshInstructions?: () => Promise<void>;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    // telemetry-exempt: a missing folder is simply nothing to remove.
    return false;
  }
}

/** Bumped by every Forget everything, from any surface, so a confirmation read before it goes stale (#3206). */
let forgetGeneration = 0;

/** How many times memory was forgotten in this run. A phone's Forget everything confirmation is bound to it. */
export function getForgetGeneration(): number {
  return forgetGeneration;
}

/**
 * Everything Forget everything removes from disk, in the order it removes it:
 * memory, its access record, the live call journal, the old notes and every
 * notes archive. The erase and a phone's confirmation both read this one list, so what a
 * confirmation is bound to can't drift from what it erases (#4663).
 */
async function forgetTargets(deps: ForgetDeps): Promise<{ memory: string; targets: string[] }> {
  const memory = (deps.memoryPath ?? getDispatcherMemoryPath)();
  return { memory, targets: [memory, memoryAccessPath(memory), callJournalPath(memory), (deps.notesPath ?? getDispatcherNotesPath)(), ...(await (deps.listArchives ?? listNotesArchives)())] };
}

/**
 * What Forget everything would erase now, as one opaque digest: every file
 * under each of its targets (path, size, modified and changed time; ctime
 * moves on any write and can't be set back) and the news held for the next
 * check-in. A phone's Forget everything confirmation is bound to it, so one
 * read before any of that changed (memory, notes, an archive, held news) no
 * longer confirms erasing it. Never throws: a missing target reads as absent.
 */
export async function forgetScopeFingerprint(deps: ForgetDeps = {}): Promise<string> {
  const { targets } = await forgetTargets(deps);
  const hash = createHash('sha256');
  const add = (...parts: unknown[]) => hash.update(JSON.stringify(parts)).update('\n');
  const walk = async (target: string, full: string): Promise<void> => {
    let stat: import('fs').Stats;
    try {
      stat = await fsp.lstat(full);
    } catch {
      // telemetry-exempt: a missing target, or a file removed while it was read, counts as absent.
      add('absent', target, path.relative(target, full));
      return;
    }
    if (!stat.isDirectory()) { add('file', target, path.relative(target, full), stat.size, stat.mtimeMs, stat.ctimeMs); return; }
    let names: string[];
    try {
      names = (await fsp.readdir(full)).sort();
    } catch {
      // telemetry-exempt: an unreadable folder still counts as present, with its own times.
      names = [];
    }
    add('dir', target, path.relative(target, full), stat.mtimeMs, stat.ctimeMs, names.length);
    for (const name of names) await walk(target, path.join(full, name));
  };
  for (const target of targets) await walk(target, target);
  add('held', (deps.heldNews ?? heldNews)());
  return hash.digest('hex');
}

/** Remove the Dispatcher's memory and held news. Agents, connections and Actions are not touched. */
export async function forgetEverything(deps: ForgetDeps = {}): Promise<ForgetEverythingResult> {
  // Before anything goes, so a second request confirmed for the same memory can't run it again.
  forgetGeneration++;
  const { memory, targets } = await forgetTargets(deps);
  await forgetCallJournal(callJournalPath(memory));

  let removed = 0;
  for (const target of targets) {
    if (!(await exists(target))) continue;
    await fsp.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    removed++;
  }
  await (deps.ensureLayout ?? ensureMemoryLayout)(memory);
  const heldNews = (deps.clearHeld ?? clearHeldNews)();

  try {
    await (deps.refreshInstructions ?? refreshDispatcherInstructions)();
  } catch (err) {
    // telemetry-exempt: memory is already cleared; each start writes the instructions again anyway.
    appLog('core:dispatcher', 'warn', 'Instructions not rewritten after Forget everything', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  }
  // Layout/instruction refresh may read the new index; none of that is retained access.
  await fsp.rm(memoryAccessPath(memory), { force: true });
  await fsp.rm(path.join(memory, 'history'), { recursive: true, force: true });
  appLog('core:dispatcher', 'info', 'Dispatcher memory forgotten', { meta: { removed, heldNews } });
  return { removed, heldNews };
}
