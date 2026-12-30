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
 * - the live voice call journal, so crash recovery can't bring it back either;
 * - save files a crash left beside the single files above. Only those files'
 *   own, and never one a save is using now.
 * - damaged copies of the news state.
 *
 * What stays: the Dispatcher's agents and their ids, connections and links,
 * permissions, Actions and subscriptions, Behavior, and its conversation.
 * Clear chat (#3043) is the separate way to start the conversation over.
 *
 * It runs alone (dispatcher-memory-gate): saves under way finish first and are
 * erased with the rest, and later ones wait. It succeeds only when everything
 * above is gone. When part of it can't be erased, the rest still goes and the
 * reset fails, so asking again finishes it.
 *
 * Both instructions files are written again afterwards. An agent's card lived
 * on its memory page, so the next card sync asks it again (#3041).
 */
import { createHash } from 'crypto';
import type { Stats } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { cleanupFileIdentity, removeCleanupFile, removeStrandedTempFile, strandedTempFiles, verifyCleanupParent } from '../../util/atomic-file';
import { DEFAULT_SET_ASIDE_ATTEMPTS } from '../../util/state-file-backup';
import { logFailure } from '../log-failure';
import { appLog } from '../log-service';
import { dispatcherDirectoryExists, getDispatcherMemoryPath, getDispatcherNotesPath, getDispatcherPath } from './dispatcher-paths';
import { ensureMemoryLayout, MEMORY_HISTORY_DIR, memoryAccessPath } from './dispatcher-memory';
import { withMemoryReset } from './dispatcher-memory-gate';
import { listNotesArchives } from './dispatcher-memory-migration';
import { cachedHeldNews, forgetHeldNews, getNewsStatePath, heldNews } from './dispatcher-news';
import { refreshDispatcherInstructions } from './dispatcher-service';
import { callJournalPath, drainCallJournal, forgetCallJournal, prepareForgetCallJournal } from './dispatcher-voice-call-log';
import type { ForgetEverythingResult } from '../../../shared/dispatcher-settings-page';

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.lstat(p);
    return true;
  } catch (err) {
    // Only a missing path is nothing to remove: one that can't be looked at may still be there.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Windows can refuse a delete while a scanner has the file open, so each one is retried. */
function erase(target: string): Promise<void> {
  return fsp.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** Bumped by every Forget everything, from any surface, so a confirmation read before it goes stale (#3206). */
let forgetGeneration = 0;

/** How many times memory was forgotten in this run. A phone's Forget everything confirmation is bound to it. */
export function getForgetGeneration(): number {
  return forgetGeneration;
}

interface DamagedNewsCopy {
  readonly file: string;
  readonly parent: Readonly<Stats>;
  readonly identity: string;
}

interface ForgetPlan {
  readonly fingerprint: string;
  readonly targets: readonly string[];
  readonly stranded: readonly string[];
  readonly copies: readonly DamagedNewsCopy[];
  readonly errors: readonly unknown[];
}

async function damagedNewsCopies(note: (where: string, error: unknown) => void): Promise<DamagedNewsCopy[]> {
  const directory = path.dirname(getNewsStatePath());
  let parent: Stats | undefined;
  let names: string[];
  try {
    parent = await fsp.lstat(directory);
    if (!parent.isDirectory()) throw new Error('The Clubhouse folder must be a directory.');
    names = await fsp.readdir(directory);
  } catch (err) {
    // telemetry-exempt: the reset reports anything it could not inspect.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent !== undefined) note(directory, err);
    return [];
  }
  const copies: DamagedNewsCopy[] = [];
  for (const name of names.sort()) {
    // openStateFileSync sets damaged news aside using Date.now() and a zero-based attempt.
    const match = /^dispatcher-news\.json\.corrupt-(0|[1-9]\d*)-(0|[1-9]\d*)$/.exec(name);
    if (!match) continue;
    const [, timestamp, attempt] = match;
    if (Number(attempt) >= DEFAULT_SET_ASIDE_ATTEMPTS || Number.isNaN(new Date(Number(timestamp)).getTime())) continue;
    const file = path.join(directory, name);
    try {
      const stat = await fsp.lstat(file);
      if (stat.isFile() && stat.nlink === 1) {
        copies.push(Object.freeze({ file, parent: Object.freeze(parent), identity: cleanupFileIdentity(stat) }));
      }
    } catch (err) {
      // telemetry-exempt: a missing copy is gone, and the reset reports other errors.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') note(file, err);
    }
  }
  // Even if every listed copy disappeared, the scan must still cover the same folder.
  try {
    await verifyCleanupParent(directory, parent);
  } catch (err) {
    // telemetry-exempt: report the invalid scan along with other unreadable targets.
    note(directory, err);
    return [];
  }
  return copies;
}

/**
 * Everything Forget everything removes from disk, in the order it removes it:
 * memory, its access record, the live call journal, the old notes, every notes
 * archive, the save files a crash left (`stranded`), and damaged news copies.
 * The phone keeps the targets it confirmed. Desktop resets discover them after
 * loading and clearing held news (#4663).
 *
 * Never rejects: a place that couldn't be looked in is in `unreadable`, and
 * everything else is still listed, so it doesn't keep the rest from being erased.
 */
async function forgetTargets() {
  const memory = getDispatcherMemoryPath();
  const access = memoryAccessPath(memory);
  const journal = callJournalPath(memory);
  const targets: string[] = [];
  const stranded: string[] = [];
  const unreadable: Array<{ path: string; error: unknown }> = [];
  const note = (where: string, error: unknown) => { unreadable.push({ path: where, error }); };
  try {
    if (await dispatcherDirectoryExists()) {
      targets.push(memory, access, journal, getDispatcherNotesPath());
      targets.push(...await listNotesArchives(undefined, note));
      for (const file of [journal, access]) stranded.push(...await strandedTempFiles(file, note));
    }
  } catch (err) {
    // telemetry-exempt: the caller treats the Dispatcher targets as unreadable.
    note(getDispatcherPath(), err);
  }
  stranded.push(...await strandedTempFiles(getNewsStatePath(), note));
  return { targets, stranded, unreadable };
}

/**
 * What Forget everything would erase now, as one opaque digest: every file
 * under each of its targets (path, size, modified and changed time; ctime
 * moves on any write and can't be set back) and the news held for the next
 * check-in. A phone's Forget everything confirmation is bound to it, so one
 * read before any of that changed (memory, notes, an archive, held news) no
 * longer confirms erasing it. A missing target reads as absent. Return null
 * while news is unreadable or the damaged-copy scan is incomplete.
 */
async function sampleForgetPlan<T>(accept: (plan: ForgetPlan | null) => T): Promise<T> {
  // Start loading news now so a transient read failure can be retried after the walk.
  heldNews();
  const { targets, stranded, unreadable } = await forgetTargets();
  const hash = createHash('sha256');
  const add = (...parts: unknown[]) => hash.update(JSON.stringify(parts)).update('\n');
  const walk = async (target: string, full: string): Promise<void> => {
    let stat: Stats;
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
  for (const target of [...targets, ...stranded]) await walk(target, target);

  // Finish all reads that can set damaged news aside before listing copies.
  heldNews();
  const wasLoaded = cachedHeldNews().loaded;
  let scanFailed = false;
  const listCopies = () => {
    scanFailed = false;
    return damagedNewsCopies(() => { scanFailed = true; });
  };
  let copies = await listCopies();
  // A report can itself recover the file after readdir. Once loaded, news
  // stays in memory, so at most one more scan is needed. Don't yield again
  // between sampling the latest reports and finishing the digest.
  if (!wasLoaded && cachedHeldNews().loaded) copies = await listCopies();
  const { loaded, held } = cachedHeldNews();
  if (!loaded || scanFailed) return accept(null);
  for (const { file, parent, identity } of copies) add('damaged', file, parent.dev, parent.ino, identity);
  for (const { path: where, error } of unreadable) add('unreadable', where, (error as NodeJS.ErrnoException)?.code ?? null);
  add('held', held);
  return accept(Object.freeze({
    fingerprint: hash.digest('hex'),
    targets: Object.freeze(targets),
    stranded: Object.freeze(stranded),
    copies: Object.freeze(copies),
    errors: Object.freeze(unreadable.map(({ error }) => error)),
  }));
}

export function readForgetPlan(): Promise<ForgetPlan | null> {
  return sampleForgetPlan((plan) => plan);
}

export async function forgetScopeFingerprint(): Promise<string | null> {
  return (await readForgetPlan())?.fingerprint ?? null;
}

interface ConfirmedForget {
  readonly plan: ForgetPlan;
  assertCurrent(fingerprint: string | null): void;
  rejectBusy(): never;
  assertAuthorized(): void;
}

let desktopResets = 0;
let phoneReset: Promise<void> | undefined;

/** Remove the Dispatcher's memory and held news. Agents, connections and Actions are not touched. */
export async function forgetEverything(
  refreshInstructions: () => Promise<void> = refreshDispatcherInstructions,
  confirmed?: ConfirmedForget,
): Promise<ForgetEverythingResult> {
  const memory = getDispatcherMemoryPath();
  const failures: unknown[] = [];
  let result: ForgetEverythingResult;
  if (confirmed) {
    if (phoneReset || desktopResets > 0) confirmed.rejectBusy();
    // Reserve and consume the confirmation before yielding. The final check
    // compares the other token fields using the generation the phone confirmed.
    forgetGeneration++;
    const cutoff = Date.now();
    let release!: () => void;
    phoneReset = new Promise<void>((resolve) => { release = resolve; });
    try {
      await drainCallJournal();
      result = await withMemoryReset(async (begin) => {
        const forgetJournal = await prepareForgetCallJournal(callJournalPath(memory), failures);
        // Begin in the same turn as the final held-news sample.
        return sampleForgetPlan((current) => {
          confirmed.assertCurrent(current?.fingerprint ?? null);
          confirmed.assertAuthorized();
          begin();
          forgetJournal(cutoff);
          return eraseAll(memory, failures, confirmed.plan);
        });
      }, { deferReset: true });
    } finally {
      phoneReset = undefined;
      release();
    }
  } else {
    desktopResets++;
    try {
      if (phoneReset) await phoneReset;
      forgetGeneration++;
      // The journal queue can hold a save that needs the memory gate.
      try {
        await forgetCallJournal(callJournalPath(memory));
      } catch (err) {
        // telemetry-exempt: report the original failure after completing the reset.
        failures.push(err);
      }
      result = await withMemoryReset(() => eraseAll(memory, failures));
    } finally {
      desktopResets--;
    }
  }

  const { removed, heldNews } = result;
  // After the reset lets go: this waits for the service's queue, which can hold a save the reset was holding.
  try {
    await refreshInstructions();
  } catch (err) {
    // telemetry-exempt: memory is already cleared; each start writes the instructions again anyway.
    logFailure('core:dispatcher', 'Instructions not rewritten after Forget everything', err);
  }
  appLog('core:dispatcher', 'info', 'Dispatcher memory forgotten', { meta: { removed, heldNews } });
  return { removed, heldNews };
}

async function collectForgetTargets() {
  const { targets, stranded, unreadable } = await forgetTargets();
  const copies = await damagedNewsCopies((where, error) => { unreadable.push({ path: where, error }); });
  return { targets, stranded, copies, errors: unreadable.map(({ error }) => error) };
}

/** Every target, then the fresh layout. Tries all of it, then throws the first failure. */
async function eraseAll(memory: string, failures: unknown[], plan?: ForgetPlan): Promise<ForgetEverythingResult> {
  const dispatcher = getDispatcherPath();
  const canInspect = async (target: string) => path.dirname(target) !== dispatcher || await dispatcherDirectoryExists();
  const attempt = async (step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (err) {
      // telemetry-exempt: the first failure is thrown once the rest was tried
      failures.push(err);
    }
  };
  let removed = 0;
  let heldNews = 0;
  // Phones already confirmed a loaded news state. On desktop, finish loading
  // and saving news before listing copies so any file set aside is included.
  await attempt(async () => { heldNews = await forgetHeldNews(); });
  await attempt(async () => {
    const { targets, stranded, copies, errors } = plan ?? await collectForgetTargets();
    for (const target of targets) {
      await attempt(async () => {
        if (!await canInspect(target) || !await exists(target)) return;
        await erase(target);
        removed++;
      });
    }
    for (const file of stranded) {
      await attempt(async () => {
        if (!await canInspect(file)) return;
        await removeStrandedTempFile(file);
        removed++;
      });
    }
    for (const { file, parent, identity } of copies) {
      await attempt(async () => {
        if (await removeCleanupFile(file, parent, { requireSingleLink: true, expected: identity })) removed++;
      });
    }
    // What couldn't be looked at may still be there, so the reset fails, once the rest is gone.
    failures.push(...errors);
  });
  // Read again, from disk: only what is really gone counts as forgotten.
  await attempt(async () => {
    const { targets, stranded, copies, errors } = await collectForgetTargets();
    failures.push(...errors);
    for (const target of [...targets, ...stranded, ...copies.map(({ file }) => file)]) {
      if (await canInspect(target) && await exists(target)) throw new Error(`Some of the Dispatcher's memory is still there: ${path.basename(target)}`);
    }
  });
  await attempt(async () => {
    if (!await dispatcherDirectoryExists()) {
      await fsp.mkdir(path.dirname(dispatcher), { recursive: true });
      await fsp.mkdir(dispatcher);
    }
    const access = memoryAccessPath(memory);
    if (await exists(memory) || await exists(access)) throw new Error('Some of the Dispatcher\'s memory is still there.');
    // An exclusive mkdir prevents reusing a path that appeared after the absence check.
    await fsp.mkdir(memory);
    const fresh = await fsp.lstat(memory);
    if (!fresh.isDirectory()) throw new Error('The new memory folder must be a directory.');
    if (!await dispatcherDirectoryExists()) throw new Error('The Dispatcher folder is missing.');
    await attempt(async () => { await ensureMemoryLayout(memory); });
    // Writing the fresh index can leave a version and an access entry of its own.
    if (!await dispatcherDirectoryExists()) throw new Error('The Dispatcher folder is missing.');
    const current = await fsp.lstat(memory);
    if (!current.isDirectory() || current.dev !== fresh.dev || current.ino !== fresh.ino) {
      throw new Error('The new memory folder changed during the reset.');
    }
    await attempt(() => erase(path.join(memory, MEMORY_HISTORY_DIR)));
    await attempt(async () => {
      if (await dispatcherDirectoryExists()) await erase(access);
    });
  });
  if (failures.length > 0) throw failures[0];
  return { removed, heldNews };
}
