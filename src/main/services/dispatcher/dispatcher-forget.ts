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
 * Anything named like a damaged copy that isn't an ordinary file with a single
 * link stays too, and the result says so.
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
import { lstatSync, mkdirSync, statSync, type Stats } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { cleanupFileIdentity, removeCleanupFile, strandedTempFiles, verifyCleanupParent } from '../../util/atomic-file';
import { DEFAULT_SET_ASIDE_ATTEMPTS } from '../../util/state-file-backup';
import { logFailure } from '../log-failure';
import { appLog } from '../log-service';
import { getDispatcherMemoryPath, getDispatcherNotesPath, getDispatcherPath } from './dispatcher-paths';
import { ensureMemoryLayout, MEMORY_HISTORY_DIR, memoryAccessPath } from './dispatcher-memory';
import { withMemoryReset } from './dispatcher-memory-gate';
import { listNotesArchives } from './dispatcher-memory-migration';
import { assertHeldNewsFolder, cachedHeldNews, forgetHeldNews, getNewsStatePath, heldNews } from './dispatcher-news';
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

/** Reset generation. A phone confirmation consumes its generation at reservation, even if cleanup fails. */
export function getForgetGeneration(): number {
  return forgetGeneration;
}

// A boolean discriminant keeps absent and witnessed roots distinct without strictNullChecks.
type NewsRoot = { readonly configured: string } & (
  | { readonly present: true; readonly resolved: string; readonly entry: Stats; readonly parent: Stats }
  | { readonly present: false; readonly resolved: null }
);

async function rootEntry(configured: string): Promise<Stats | null> {
  try {
    return await fsp.lstat(configured);
  } catch (err) {
    // telemetry-exempt: an absent entry is distinct from an alias with a missing target.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

const sameEntry = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const rootChanged = () => new Error('The Clubhouse folder parent changed during the reset.');

async function verifyNewsRoot(root: NewsRoot): Promise<void> {
  const entry = await rootEntry(root.configured);
  if (root.present === false) {
    if (!entry) return;
  } else if (entry && sameEntry(entry, root.entry)) {
    const target = await fsp.stat(root.configured);
    if (target.isDirectory() && sameEntry(target, root.parent)) {
      await verifyCleanupParent(root.resolved, root.parent);
      return;
    }
  }
  throw rootChanged();
}

// Check the mapping after authorization or leaf inspection without yielding.
function newsRootStillMapped(root: NewsRoot): boolean {
  try {
    const entry = lstatSync(root.configured, { throwIfNoEntry: false });
    if (root.present === false) return entry === undefined;
    if (!entry || !sameEntry(entry, root.entry)) return false;
    const target = statSync(root.configured);
    const parent = lstatSync(root.resolved);
    return target.isDirectory() && parent.isDirectory()
      && sameEntry(target, root.parent) && sameEntry(parent, root.parent);
  } catch {
    // telemetry-exempt: any failed recheck invalidates authorization.
    return false;
  }
}

async function resolveNewsRoot(configured = path.dirname(getNewsStatePath())): Promise<NewsRoot> {
  const entry = await rootEntry(configured);
  if (!entry) return { configured, present: false, resolved: null };
  // Only the configured app data directory may resolve through a link.
  const resolved = await fsp.realpath(configured);
  const parent = await fsp.lstat(resolved);
  const root: NewsRoot = { configured, present: true, resolved, entry, parent };
  await verifyNewsRoot(root);
  return root;
}

function anchored(root: NewsRoot, file: string): string {
  return root.present === false ? file : path.join(root.resolved, path.relative(root.configured, file));
}

function assertRootNow(root: NewsRoot): void {
  if (!newsRootStillMapped(root)) throw rootChanged();
}

const dispatcherChanged = () => new Error('The Dispatcher folder changed during the reset.');

function assertDispatcherNow(root: NewsRoot, dispatcher: Stats | null): void {
  assertRootNow(root);
  const current = lstatSync(anchored(root, getDispatcherPath()), { throwIfNoEntry: false });
  if (dispatcher === null ? current !== undefined : !current?.isDirectory() || !sameEntry(current, dispatcher)) {
    throw dispatcherChanged();
  }
}

async function witnessDispatcher(root: NewsRoot): Promise<Stats | null> {
  assertRootNow(root);
  const entry = await rootEntry(anchored(root, getDispatcherPath()));
  if (entry && !entry.isDirectory()) throw new Error('The Dispatcher folder must be a directory.');
  assertDispatcherNow(root, entry);
  return entry;
}

interface DamagedNewsCopy {
  readonly file: string;
  readonly identity: string;
}

interface StrandedSave extends DamagedNewsCopy {
  readonly configuredTemp: string;
  readonly inDispatcher: boolean;
}

interface ForgetPlan {
  readonly fingerprint: string;
  readonly root: NewsRoot;
  readonly dispatcher: Stats | null;
  readonly targets: readonly string[];
  readonly stranded: readonly StrandedSave[];
  readonly copies: readonly DamagedNewsCopy[];
  readonly errors: readonly unknown[];
}

/** `keep` is called for an entry with a damaged copy's name that isn't safe to delete, so it stays. */
async function damagedNewsCopies(
  root: NewsRoot,
  note: (where: string, error: unknown) => void,
  keep?: () => void,
): Promise<DamagedNewsCopy[]> {
  const directory = root.resolved;
  if (directory === null) {
    try {
      await verifyNewsRoot(root);
    } catch (err) {
      // telemetry-exempt: an absent scan cannot authorize a folder that appeared.
      note(root.configured, err);
    }
    return [];
  }
  let names: string[];
  try {
    await verifyNewsRoot(root);
    names = await fsp.readdir(directory);
  } catch (err) {
    // telemetry-exempt: the reset reports anything it could not inspect.
    note(directory, err);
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
        copies.push(Object.freeze({ file, identity: cleanupFileIdentity(stat) }));
      } else {
        keep?.();
      }
    } catch (err) {
      // telemetry-exempt: a missing copy is gone, and the reset reports other errors.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') note(file, err);
    }
  }
  // Even if every listed copy disappeared, the scan must still cover the same folder.
  try {
    await verifyNewsRoot(root);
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
async function forgetTargets(root: NewsRoot, dispatcher: Stats | null | undefined) {
  const memory = getDispatcherMemoryPath();
  const access = memoryAccessPath(memory);
  const journal = callJournalPath(memory);
  const targets: string[] = [];
  const stranded: StrandedSave[] = [];
  const unreadable: Array<{ path: string; error: unknown }> = [];
  const note = (where: string, error: unknown) => { unreadable.push({ path: where, error }); };
  const scan = (configuredFile: string, inDispatcher: boolean) => strandedTempFiles(anchored(root, configuredFile), note, {
    configuredFile,
    capture: (file, stat) => {
      const configuredTemp = path.join(path.dirname(configuredFile), path.basename(file));
      stranded.push(Object.freeze({ file, configuredTemp, inDispatcher, identity: cleanupFileIdentity(stat) }));
    },
  });
  try {
    if (dispatcher) {
      assertDispatcherNow(root, dispatcher);
      targets.push(memory, access, journal, getDispatcherNotesPath());
      targets.push(...await listNotesArchives(undefined, note));
      for (const file of [journal, access]) {
        assertDispatcherNow(root, dispatcher);
        await scan(file, true);
      }
    }
  } catch (err) {
    // telemetry-exempt: the caller treats the Dispatcher targets as unreadable.
    note(getDispatcherPath(), err);
  }
  try {
    assertRootNow(root);
    if (root.present === true) await scan(getNewsStatePath(), false);
  } catch (err) {
    // telemetry-exempt: the reset reports a changed mapping.
    note(root.configured, err);
  }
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
  let root: NewsRoot;
  let dispatcher: Stats | null;
  try {
    root = await resolveNewsRoot();
    dispatcher = await witnessDispatcher(root);
    assertDispatcherNow(root, dispatcher);
  } catch {
    // telemetry-exempt: no confirmation is available without a trustworthy root.
    return accept(null);
  }
  // Start loading news now so a transient read failure can be retried after the walk.
  heldNews();
  const { targets, stranded, unreadable } = await forgetTargets(root, dispatcher);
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
  for (const target of targets) {
    try {
      assertDispatcherNow(root, dispatcher);
    } catch {
      // telemetry-exempt: the original scope can no longer be inspected.
      return accept(null);
    }
    await walk(target, target);
  }

  // Finish all reads that can set damaged news aside before listing copies.
  if (!newsRootStillMapped(root)) return accept(null);
  heldNews();
  const wasLoaded = cachedHeldNews().loaded;
  let scanFailed = false;
  const listCopies = () => {
    scanFailed = false;
    return damagedNewsCopies(root, () => { scanFailed = true; });
  };
  let copies = await listCopies();
  // A report can itself recover the file after readdir. Once loaded, news
  // stays in memory, so at most one more scan is needed. Don't yield again
  // between sampling the latest reports and finishing the digest.
  if (!scanFailed && !wasLoaded && cachedHeldNews().loaded) copies = await listCopies();
  const { loaded, held } = cachedHeldNews();
  if (!loaded || scanFailed) return accept(null);
  add('root', root.configured, root.resolved, root.present === false ? null
    : [root.entry.dev, root.entry.ino, root.parent.dev, root.parent.ino]);
  try {
    assertDispatcherNow(root, dispatcher);
  } catch {
    // telemetry-exempt: a changed directory invalidates the sample.
    return accept(null);
  }
  add('dispatcher', dispatcher && [dispatcher.dev, dispatcher.ino]);
  for (const { file, identity } of stranded) add('stranded', file, identity);
  for (const { file, identity } of copies) add('damaged', file, identity);
  for (const { path: where, error } of unreadable) add('unreadable', where, (error as NodeJS.ErrnoException)?.code ?? null);
  add('held', held);
  return accept(Object.freeze({
    fingerprint: hash.digest('hex'),
    root,
    dispatcher,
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
          try {
            assertDispatcherNow(confirmed.plan.root, confirmed.plan.dispatcher);
          } catch {
            // telemetry-exempt: the confirmation cannot authorize the changed scope.
            confirmed.rejectBusy();
          }
          begin();
          forgetJournal(cutoff);
          return eraseAll(memory, failures, confirmed.plan.root, confirmed.plan);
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
      const root = await resolveNewsRoot();
      // Refuse before erasing anything when this folder's held news couldn't be cleared.
      await assertHeldNewsFolder();
      // That can wait for a save, so the folder is checked again right before the journal cleanup.
      assertRootNow(root);
      // The journal queue can hold a save that needs the memory gate.
      try {
        await forgetCallJournal(callJournalPath(memory));
      } catch (err) {
        // telemetry-exempt: report the original failure after completing the reset.
        failures.push(err);
      }
      result = await withMemoryReset(() => eraseAll(memory, failures, root));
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
  return result;
}

async function collectForgetTargets(root: NewsRoot, dispatcher: Stats | null | undefined) {
  const { targets, stranded, unreadable } = await forgetTargets(root, dispatcher);
  let damagedCopiesKept = false;
  const copies = await damagedNewsCopies(
    root,
    (where, error) => { unreadable.push({ path: where, error }); },
    () => { damagedCopiesKept = true; },
  );
  return { targets, stranded, copies, damagedCopiesKept, errors: unreadable.map(({ error }) => error) };
}

/** Every target, then the fresh layout. Tries all of it, then throws the first failure. */
async function eraseAll(
  memory: string,
  failures: unknown[],
  root: NewsRoot,
  plan?: ForgetPlan,
): Promise<ForgetEverythingResult> {
  const assertRoot = () => verifyNewsRoot(root);
  let dispatcher = plan?.dispatcher;
  if (!plan) {
    await assertRoot();
    try {
      dispatcher = await witnessDispatcher(root);
    } catch (err) {
      // telemetry-exempt: independent news cleanup can still run.
      failures.push(err);
    }
  }
  const assertScopeNow = (inDispatcher: boolean) => {
    if (inDispatcher) {
      if (dispatcher === undefined) throw dispatcherChanged();
      assertDispatcherNow(root, dispatcher);
    } else {
      assertRootNow(root);
    }
  };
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
  let damagedCopiesKept = false;
  // Phones already confirmed a loaded news state. On desktop, finish loading
  // and saving news before listing copies so any file set aside is included.
  await attempt(async () => {
    assertRootNow(root);
    heldNews = await forgetHeldNews();
  });
  await attempt(async () => {
    await assertRoot();
    const { targets, stranded, copies, errors } = plan ?? await collectForgetTargets(root, dispatcher);
    for (const target of targets) {
      await attempt(async () => {
        await assertRoot();
        assertScopeNow(true);
        const file = anchored(root, target);
        if (!await exists(file)) return;
        assertScopeNow(true);
        await erase(file);
        removed++;
      });
    }
    for (const { file, identity, configuredTemp, inDispatcher } of stranded) {
      await attempt(async () => {
        const parent = inDispatcher ? dispatcher : root.present === false ? null : root.parent;
        if (!parent) throw dispatcherChanged();
        assertScopeNow(inDispatcher);
        if (await removeCleanupFile(file, parent, {
          expected: identity, configuredTemp, beforeUnlink: () => assertScopeNow(inDispatcher),
        })) removed++;
      });
    }
    if (root.present === true) {
      const { parent } = root;
      for (const { file, identity } of copies) {
        await attempt(async () => {
          if (await removeCleanupFile(file, parent, { requireSingleLink: true, expected: identity, beforeUnlink: () => assertRootNow(root) })) removed++;
        });
      }
    }
    // What couldn't be looked at may still be there, so the reset fails, once the rest is gone.
    failures.push(...errors);
  });
  // Read again, from disk: only what is really gone counts as forgotten.
  await attempt(async () => {
    await assertRoot();
    const { targets, stranded, copies, damagedCopiesKept: kept, errors } = await collectForgetTargets(root, dispatcher);
    // Only this last look decides it: an entry seen earlier may be gone, and one may have arrived since.
    damagedCopiesKept = kept;
    failures.push(...errors);
    for (const target of [...targets.map((file) => anchored(root, file)), ...stranded.map(({ file }) => file), ...copies.map(({ file }) => file)]) {
      if (await exists(target)) throw new Error(`Some of the Dispatcher's memory is still there: ${path.basename(target)}`);
    }
  });
  await attempt(async () => {
    assertScopeNow(true);
    if (root.present === false) {
      await fsp.mkdir(path.dirname(root.configured), { recursive: true });
      assertScopeNow(true);
      mkdirSync(root.configured);
      const parent = lstatSync(root.configured);
      const resolved = await fsp.realpath(root.configured);
      if (!parent.isDirectory()) throw rootChanged();
      root = { configured: root.configured, present: true, resolved, entry: parent, parent };
      assertScopeNow(true);
    }
    const directory = anchored(root, getDispatcherPath());
    if (dispatcher === null) {
      mkdirSync(directory);
      dispatcher = lstatSync(directory);
      assertScopeNow(true);
    }
    const layout = anchored(root, memory);
    const access = memoryAccessPath(layout);
    if (await exists(layout) || await exists(access)) throw new Error("Some of the Dispatcher's memory is still there.");
    // An exclusive mkdir prevents reusing a path that appeared after the absence check.
    assertScopeNow(true);
    mkdirSync(layout);
    const fresh = lstatSync(layout);
    const assertLayoutNow = () => {
      assertScopeNow(true);
      const current = lstatSync(layout, { throwIfNoEntry: false });
      if (!fresh.isDirectory() || !current?.isDirectory() || !sameEntry(current, fresh)) {
        throw new Error('The new memory folder changed during the reset.');
      }
    };
    await attempt(async () => {
      assertLayoutNow();
      await ensureMemoryLayout(layout, { prepare: async () => {}, check: assertLayoutNow, beforeWrite: assertLayoutNow });
    });
    // Writing the fresh index can leave a version and an access entry of its own.
    for (const file of [path.join(layout, MEMORY_HISTORY_DIR), access]) {
      await attempt(async () => {
        assertLayoutNow();
        await erase(file);
      });
    }
  });
  if (failures.length > 0) throw failures[0];
  assertScopeNow(true);
  const result: ForgetEverythingResult = { removed, heldNews };
  if (damagedCopiesKept) result.damagedCopiesKept = true;
  return result;
}
