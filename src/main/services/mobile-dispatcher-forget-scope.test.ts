/**
 * A phone's Forget everything against the real store (#4663): the real
 * confirmation fingerprint and the real erase, on a temporary base folder.
 * A confirmation read before anything Forget everything would erase changed
 * (held news, the old notes, a notes archive, memory) is refused and erases
 * nothing; a fresh one erases exactly what the desktop's Forget everything does.
 */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'async_hooks';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({
  base: '', enabled: false, switches: 0, newsReadFailures: 0,
  deniedListing: null as string | null,
  deniedStat: null as string | null,
  onRm: null as null | ((target: string) => Promise<void>),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const readFileSync = (file: fs.PathOrFileDescriptor, options?: Parameters<typeof actual.readFileSync>[1]) => {
    if (file === path.join(h.base, 'dispatcher-news.json') && h.newsReadFailures > 0) {
      h.newsReadFailures--;
      throw Object.assign(new Error('News temporarily unreadable'), { code: 'EIO' });
    }
    return actual.readFileSync(file, options);
  };
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const rm: typeof actual.rm = async (target, options) => { await h.onRm?.(String(target)); await actual.rm(target, options); };
  const check = (target: unknown, denied: string | null) => {
    if (target === denied) throw Object.assign(new Error('Cannot inspect target'), { code: 'EIO' });
  };
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    check(args[0], h.deniedStat);
    return actual.lstat(...args);
  }) as typeof actual.lstat;
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    check(args[0], h.deniedListing);
    return actual.readdir(...args);
  }) as typeof actual.readdir;
  return { ...actual, rm, lstat, readdir, default: { ...actual, rm, lstat, readdir } };
});

vi.mock('./base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => [] } }));
vi.mock('./agent-config', () => ({ getDurableConfig: vi.fn(async () => null), updateDurable: vi.fn(async () => undefined) }));
vi.mock('./agent-system', () => ({ isAgentRunning: () => false }));
vi.mock('../orchestrators', () => ({ getProvider: () => undefined }));
vi.mock('../window-chrome', () => ({ newChromeEnabled: () => true }));
vi.mock('./dispatcher/dispatcher-usage', () => ({ getDispatcherUsageSplit: () => null }));
vi.mock('./dispatcher/dispatcher-clear-chat', () => ({ clearDispatcherChat: vi.fn(), getClearChatGeneration: () => 0 }));
vi.mock('./dispatcher/dispatcher-channel', () => ({ CHAT_UPDATE_TAG: '[FROM:Clubhouse]', setChatDelivery: () => {} }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  DISPATCHER_NAME: 'Dispatcher',
  defaultDispatcherOrchestrator: () => 'claude-code',
  getDispatcherAgentId: () => 'coordinator',
  isDispatcherIdentityAgentId: (id: string) => id === 'coordinator' || id === 'chat',
  refreshDispatcherInstructions: vi.fn(async () => undefined),
  // Its agent exists; the switch is off unless a test turns it on.
  getDispatcherState: () => ({ enabled: h.enabled, agentId: 'coordinator', behavior: { level: 'standard', provider: null, auto: { ready: true } }, models: { byHand: false }, personality: { preset: 'concise', text: '' } }),
  getDispatcherChatConfig: () => (h.enabled ? { id: 'chat', name: 'Dispatcher', color: 'indigo' } : null),
  getDispatcherSwitchGeneration: () => h.switches,
}));

import { buildDispatcherSettings, buildForgetConfirmation, clearDispatcherChatFromPhone, forgetDispatcherFromPhone } from './mobile-dispatcher-settings';
import { forgetEverything, getForgetGeneration } from './dispatcher/dispatcher-forget';
import { _setCallLogDepsForTesting, callJournalPath, saveCallJournal } from './dispatcher/dispatcher-voice-call-log';
import { clearDispatcherChat } from './dispatcher/dispatcher-clear-chat';
import { _resetDispatcherNewsForTesting, _whenNewsSavedForTesting, createGroupChatDelivery, heldNews } from './dispatcher/dispatcher-news';
import { DEFAULT_INDEX, writeRemoteDispatcherCard } from './dispatcher/dispatcher-memory';
import { withMemoryWork } from './dispatcher/dispatcher-memory-gate';
import { _setRenameSleepForTesting, replaceFile } from '../util/atomic-file';
import { MobileControlError } from './mobile-control';
import { getDispatcherMemoryPath } from './dispatcher/dispatcher-paths';

// Match fs.promises.realpath in the reset. On Windows, TEMP can contain an 8.3 alias.
const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-forget-scope-')));
afterAll(() => removeTestTempDirSync(top));
const base = path.join(top, 'data');
h.base = base;

const PHONE = 'phone-fingerprint';
const allow = () => {};
const inBase = (...parts: string[]) => path.join(h.base, ...parts);
const memory = () => getDispatcherMemoryPath();
const newsFile = () => inBase('dispatcher-news.json');
function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const later = (file: string) => { const t = new Date(Date.now() + 120_000); fs.utimesSync(file, t, t); };
async function holdNews(held: Array<{ text: string; at: number }>): Promise<void> {
  await _resetDispatcherNewsForTesting();
  write(newsFile(), JSON.stringify({ held, shown: [] }));
}
async function refusal(promise: Promise<unknown>) {
  try { await promise; } catch (e) { return e as { code: string; statusCode: number }; }
  throw new Error('expected a refusal');
}
const offToken = async () => (await buildForgetConfirmation(PHONE))!.expectedState!;
/** Nothing was erased: memory, notes, archive and held news are all still there. */
function intact(): void {
  expect(fs.existsSync(path.join(memory(), 'topics', 'release.md'))).toBe(true);
  expect(fs.existsSync(inBase('dispatcher', 'notes', 'unsorted.md'))).toBe(true);
  expect(fs.existsSync(inBase('dispatcher', 'notes-archive', 'old.md'))).toBe(true);
  expect(heldNews().length).toBeGreaterThan(0);
}

beforeEach(async () => {
  h.enabled = false; h.switches = 0; h.onRm = null; h.newsReadFailures = 0; h.deniedListing = null; h.deniedStat = null;
  await _resetDispatcherNewsForTesting();
  fs.rmSync(top, { recursive: true, force: true });
  h.base = base;
  fs.mkdirSync(h.base, { recursive: true });
  write(path.join(memory(), 'index.md'), '# Index\n');
  write(path.join(memory(), 'topics', 'release.md'), 'Status: confirmed\n');
  write(inBase('dispatcher', 'notes', 'unsorted.md'), 'never sorted\n');
  write(inBase('dispatcher', 'notes-archive', 'old.md'), 'old notes\n');
  write(newsFile(), JSON.stringify({ held: [{ text: 'Lint is green.', at: 1 }], shown: [] }));
  write(inBase('actions.json'), '{"actions":[{"id":"act_1"}]}');
});

describe('a phone\'s Forget everything is bound to everything it erases (#4663)', () => {
  it('refuses a confirmation read before only the held news changed', async () => {
    const token = await offToken();
    await holdNews([{ text: 'Lint is green.', at: 1 }, { text: 'Deploy done.', at: 2 }]);
    expect(await refusal(forgetDispatcherFromPhone(token, PHONE, allow))).toMatchObject({ code: 'stale_state', statusCode: 409 });
    intact();
    expect(heldNews()).toHaveLength(2);
  });

  it.each([false, true])('withholds only Forget everything while news is unreadable (enabled: %s)', async (enabled) => {
    h.enabled = enabled;
    write(newsFile(), '{damaged');
    const readSettings = async () => {
      if (!enabled) return (await buildForgetConfirmation(PHONE))!.expectedState;
      const settings = (await buildDispatcherSettings(PHONE))!;
      expect(settings.clearChat.expectedState).toMatch(/^[0-9a-f]{64}$/);
      return settings.forgetEverything.expectedState;
    };
    // Both preview reads and both command validation reads fail. A third
    // read in the reset would recover these same bytes into a new copy.
    h.newsReadFailures = 4;
    const preview = await readSettings();
    const authorize = vi.fn(allow);
    await expect(forgetDispatcherFromPhone(preview ?? 'unconfirmed', PHONE, authorize))
      .rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
    expect(preview).toBeNull();
    expect(authorize).not.toHaveBeenCalled();
    expect(h.newsReadFailures).toBe(0);
    expect(fs.readFileSync(newsFile(), 'utf8')).toBe('{damaged');
    expect(fs.readdirSync(h.base).filter((name) => name.startsWith('dispatcher-news.json.corrupt-'))).toEqual([]);
    expect(fs.existsSync(path.join(memory(), 'topics', 'release.md'))).toBe(true);

    const renewed = await readSettings();
    expect(renewed).toMatch(/^[0-9a-f]{64}$/);
    const copies = fs.readdirSync(h.base).filter((name) => name.startsWith('dispatcher-news.json.corrupt-'));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(inBase(copies[0]), 'utf8')).toBe('{damaged');
    expect(await forgetDispatcherFromPhone(renewed!, PHONE, allow)).toEqual({ removed: 4, heldNews: 0 });
    expect(fs.existsSync(inBase(copies[0]))).toBe(false);
  });

  it('includes normal held news when a preview read recovers on retry', async () => {
    h.newsReadFailures = 1;
    const token = await offToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(h.newsReadFailures).toBe(0);
    intact();
    expect(await forgetDispatcherFromPhone(token, PHONE, allow)).toEqual({ removed: 3, heldNews: 1 });
  });

  it('refuses a prior confirmation while news is unreadable, then requires a fresh one for changed news', async () => {
    const token = await offToken();
    const changed = [{ text: 'Deploy done.', at: 2 }];
    await holdNews(changed);
    h.newsReadFailures = 2;
    const authorize = vi.fn(allow);
    await expect(forgetDispatcherFromPhone(token, PHONE, authorize))
      .rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
    expect(authorize).not.toHaveBeenCalled();
    expect(h.newsReadFailures).toBe(0);
    intact();
    expect(heldNews()).toEqual(changed);
    await expect(forgetDispatcherFromPhone(token, PHONE, authorize)).rejects.toMatchObject({ code: 'stale_state' });
    expect(await forgetDispatcherFromPhone(await offToken(), PHONE, authorize)).toEqual({ removed: 3, heldNews: 1 });
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it('refuses a confirmation read before only the old notes changed', async () => {
    const token = await offToken();
    const notes = inBase('dispatcher', 'notes', 'unsorted.md');
    write(notes, 'NEVER SORTED\n');
    later(notes);
    expect(await refusal(forgetDispatcherFromPhone(token, PHONE, allow))).toMatchObject({ code: 'stale_state' });
    intact();
    expect(fs.readFileSync(notes, 'utf8')).toBe('NEVER SORTED\n');
  });

  it('refuses a confirmation read before only a notes archive changed, or a new one appeared', async () => {
    const token = await offToken();
    const archived = inBase('dispatcher', 'notes-archive', 'old.md');
    write(archived, 'OLD NOTES\n');
    later(archived);
    expect(await refusal(forgetDispatcherFromPhone(token, PHONE, allow))).toMatchObject({ code: 'stale_state' });
    const second = await offToken();
    write(inBase('dispatcher', 'notes-archive-2', 'newer.md'), 'archived again\n');
    expect(await refusal(forgetDispatcherFromPhone(second, PHONE, allow))).toMatchObject({ code: 'stale_state' });
    intact();
    expect(fs.existsSync(inBase('dispatcher', 'notes-archive-2', 'newer.md'))).toBe(true);
  });

  it('refuses a confirmation read before only a crash\'s save file appeared, and a fresh one erases it', async () => {
    const token = await offToken();
    const left = [inBase('dispatcher', '.memory-access.json.tmp-4242-7'), inBase('.dispatcher-news.json.tmp-4242-7')];
    for (const file of left) write(file, 'half saved');
    expect(await refusal(forgetDispatcherFromPhone(token, PHONE, allow))).toMatchObject({ code: 'stale_state', statusCode: 409 });
    intact();
    for (const file of left) expect(fs.existsSync(file)).toBe(true);
    expect(await forgetDispatcherFromPhone(await offToken(), PHONE, allow)).toEqual({ removed: 5, heldNews: 1 });
    for (const file of left) expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses the on-state confirmation the same way: one helper binds both', async () => {
    h.enabled = true;
    const token = (await buildDispatcherSettings(PHONE))!.forgetEverything.expectedState!;
    await holdNews([{ text: 'Lint is green.', at: 1 }, { text: 'Deploy done.', at: 2 }]);
    expect(await refusal(forgetDispatcherFromPhone(token, PHONE, allow))).toMatchObject({ code: 'stale_state' });
    intact();
  });

  it('with a fresh confirmation, erases memory, notes, archives and held news, keeps the rest, and works once', async () => {
    const token = await offToken();
    expect(await forgetDispatcherFromPhone(token, PHONE, allow)).toStrictEqual({ removed: 3, heldNews: 1 });
    expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
    expect(fs.existsSync(path.join(memory(), 'topics', 'release.md'))).toBe(false);
    expect(fs.existsSync(inBase('dispatcher', 'notes'))).toBe(false);
    expect(fs.existsSync(inBase('dispatcher', 'notes-archive'))).toBe(false);
    expect(heldNews()).toEqual([]);
    await _whenNewsSavedForTesting();
    expect(fs.readFileSync(inBase('actions.json'), 'utf8')).toBe('{"actions":[{"id":"act_1"}]}');
    expect(await refusal(forgetDispatcherFromPhone(token, PHONE, allow))).toMatchObject({ code: 'stale_state' });
  });
});

describe('a phone\'s Forget everything that overlaps a save or fails partway (#6754)', () => {
  /** Starts work as the rest of the app would, not as part of the reset it interrupts. */
  const elsewhere = AsyncLocalStorage.snapshot();
  const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

  it('applies the journal cutoff only after final phone authorization, using the time the reset began', async () => {
    // Keep the injected clock ahead of resets from other cases in this module.
    const start = Date.now() + 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const journal = callJournalPath(memory());
    const save = (callId: string, offset: number) => {
      const at = new Date(start + offset).toISOString();
      return saveCallJournal({
        callId, startedAt: at, endedAt: at, endReason: 'in_progress',
        turns: [{ speaker: 'person', at, text: 'Synthetic update' }],
      });
    };
    const savedId = () => JSON.parse(fs.readFileSync(journal, 'utf8')).call.callId;
    _setCallLogDepsForTesting({ enabled: () => true, memoryRoot: memory });
    try {
      // A known ID must be forgotten even if its timestamp is ahead of the host.
      await save('known', 20_000);
      expect(savedId()).toBe('known');
      const original = fs.readFileSync(journal);
      const authorize = vi.fn().mockImplementationOnce(allow).mockImplementation(() => {
        throw new MobileControlError('authorization_revoked', 403);
      });
      await expect(forgetDispatcherFromPhone(await offToken(), PHONE, authorize))
        .rejects.toMatchObject({ code: 'authorization_revoked', statusCode: 403 });
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(fs.readFileSync(journal)).toEqual(original);
      // Refusal must remember neither the cutoff nor the ID. Prove both can still save.
      await save('before', -1);
      expect(savedId()).toBe('before');
      await save('known', 20_000);
      expect(savedId()).toBe('known');

      const confirm = vi.fn().mockImplementationOnce(allow).mockImplementation(() => {
        clock.mockReturnValue(start + 10_000);
      });
      await forgetDispatcherFromPhone(await offToken(), PHONE, confirm);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(fs.existsSync(journal)).toBe(false);
      await save('known', 20_000);
      await save('before', -1);
      await save('at-cutoff', 0);
      expect(fs.existsSync(journal)).toBe(false);
      await save('after-start', 1);
      expect(savedId()).toBe('after-start');
    } finally {
      _setCallLogDepsForTesting(null);
      clock.mockRestore();
    }
  });

  it('waits to start the desktop reset until the running phone reset releases its reservation', async () => {
    const initial = getForgetGeneration();
    let entered!: () => void;
    let release!: () => void;
    const removing = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const generations: number[] = [];
    h.onRm = async (target) => {
      if (target !== memory()) return;
      generations.push(getForgetGeneration());
      entered();
      await held;
    };
    const phone = forgetDispatcherFromPhone(await offToken(), PHONE, allow);
    let desktop: ReturnType<typeof forgetEverything> | undefined;
    try {
      await Promise.race([removing, phone.then(() => { throw new Error('Phone reset skipped memory'); })]);
      desktop = forgetEverything();
      // Desktop increments synchronously once it is allowed to begin, before its first I/O.
      expect(getForgetGeneration()).toBe(initial + 1);
      expect(generations).toEqual([initial + 1]);
    } finally {
      release();
      await Promise.all([phone, desktop]);
    }
    expect(await phone).toEqual({ removed: 3, heldNews: 1 });
    expect((await desktop)!.heldNews).toBe(0);
    expect(generations).toEqual([initial + 1, initial + 2]);
    expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
  });

  it('holds a save made during it, and succeeds', async () => {
    const token = await offToken();
    let save: Promise<unknown> | undefined;
    h.onRm = async (target) => {
      if (save || target !== path.join(memory(), 'history')) return;
      save = elsewhere(() => writeRemoteDispatcherCard('m:x', 'Mini', 'On another computer'));
      // Time enough to land, if nothing held it.
      await Promise.race([save, pause(50)]);
      expect(fs.readdirSync(path.join(memory(), 'agents'))).toEqual([]);
    };
    expect(await forgetDispatcherFromPhone(token, PHONE, allow)).toEqual({ removed: 3, heldNews: 1 });
    await save;
    expect(fs.readdirSync(path.join(memory(), 'agents'))).toHaveLength(1);
  });

  it('fails when something can\'t be erased; its confirmation is used up, and a fresh one finishes it', async () => {
    const token = await offToken();
    const stuck = inBase('dispatcher', 'notes-archive');
    h.onRm = async (target) => { if (target === stuck) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); };
    await expect(forgetDispatcherFromPhone(token, PHONE, allow)).rejects.toThrow('EBUSY');
    expect(fs.existsSync(path.join(stuck, 'old.md'))).toBe(true);

    h.onRm = null;
    expect(await refusal(forgetDispatcherFromPhone(token, PHONE, allow))).toMatchObject({ code: 'stale_state' });
    await forgetDispatcherFromPhone(await offToken(), PHONE, allow);
    expect(fs.existsSync(stuck)).toBe(false);
    expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
  });
});

describe('phone confirmation for damaged news copies', () => {
  const copy = () => `${newsFile()}.corrupt-4242-0`;
  const replaced = () => inBase('previous-copy');

  it.each([
    { enabled: false, failListing: false },
    { enabled: true, failListing: false },
    { enabled: false, failListing: true },
    { enabled: true, failListing: true },
  ])('withholds confirmation on a failed copy scan ($enabled, list failure: $failListing)', async ({ enabled, failListing }) => {
    h.enabled = enabled;
    write(copy(), 'original');
    const read = async () => {
      if (!enabled) return (await buildForgetConfirmation(PHONE))!.expectedState;
      const settings = (await buildDispatcherSettings(PHONE))!;
      expect(settings.clearChat.expectedState).toMatch(/^[0-9a-f]{64}$/);
      return settings.forgetEverything.expectedState;
    };
    const token = (await read())!;
    if (failListing) h.deniedListing = h.base;
    else h.deniedStat = copy();
    expect(await read()).toBeNull();
    if (enabled) {
      const settings = (await buildDispatcherSettings(PHONE))!;
      await clearDispatcherChatFromPhone(settings.clearChat.expectedState!, PHONE, allow);
      expect(clearDispatcherChat).toHaveBeenCalledTimes(1);
      vi.mocked(clearDispatcherChat).mockClear();
    }
    const authorize = vi.fn(allow);
    await expect(forgetDispatcherFromPhone(token, PHONE, authorize)).rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
    expect(authorize).not.toHaveBeenCalled();
    intact();
    expect(fs.readFileSync(copy(), 'utf8')).toBe('original');

    // Scope changes while inspection is unavailable. Recovery requires a new confirmation.
    write(copy(), 'changed and recovered');
    h.deniedListing = null;
    h.deniedStat = null;
    await expect(forgetDispatcherFromPhone(token, PHONE, allow)).rejects.toMatchObject({ code: 'stale_state' });
    expect(await forgetDispatcherFromPhone((await read())!, PHONE, allow)).toEqual({ removed: 4, heldNews: 1 });
    expect(fs.existsSync(copy())).toBe(false);
  });

  it.each(['copy arrives', 'scan fails', 'permissions revoked', 'switch changes'])('refuses after the real memory gate waits: %s', async (change) => {
    const token = await offToken();
    let release!: () => void;
    const activeSave = withMemoryWork(() => new Promise<void>((resolve) => { release = resolve; }));
    let accepting!: () => void;
    const accepted = new Promise<void>((resolve) => { accepting = resolve; });
    const authorize = vi.fn(accepting);
    const reset = forgetDispatcherFromPhone(token, PHONE, authorize);
    const expected = expect(reset).rejects.toMatchObject(change === 'permissions revoked'
      ? { code: 'authorization_revoked', statusCode: 403 }
      : { code: 'stale_state', statusCode: 409 });
    await accepted;
    // Let the drained journal yield to the gate while the active save still holds it.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    let saved = false;
    const waitingSave = withMemoryWork(async () => { saved = true; });
    try {
      expect(saved).toBe(false);
      if (change === 'copy arrives') write(copy(), 'arrived during reset');
      if (change === 'scan fails') h.deniedListing = h.base;
      if (change === 'permissions revoked') authorize.mockImplementation(() => { throw new MobileControlError('authorization_revoked', 403); });
      if (change === 'switch changes') { h.enabled = true; h.switches++; }
      if (change !== 'scan fails') {
        await expect(forgetDispatcherFromPhone(await offToken(), PHONE, allow)).rejects.toMatchObject({ code: 'stale_state' });
      }
    } finally {
      release();
      await activeSave;
      await Promise.all([expected, waitingSave]);
    }
    expect(saved).toBe(true);
    h.deniedListing = null;
    intact();
    if (change === 'copy arrives') expect(fs.readFileSync(copy(), 'utf8')).toBe('arrived during reset');
    expect(await forgetDispatcherFromPhone(await offToken(), PHONE, allow)).toEqual({
      removed: change === 'copy arrives' ? 4 : 3, heldNews: 1,
    });
  });

  it('requires reconfirmation after a same-path copy replacement', async () => {
    write(copy(), 'original');
    const modified = fs.statSync(copy()).mtime;
    const token = await offToken();
    fs.renameSync(copy(), replaced());
    write(copy(), 'replaced');
    fs.utimesSync(copy(), modified, modified);

    await expect(forgetDispatcherFromPhone(token, PHONE, allow)).rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
    intact();
    expect(fs.readFileSync(copy(), 'utf8')).toBe('replaced');
    expect(fs.readFileSync(replaced(), 'utf8')).toBe('original');
    expect(await forgetDispatcherFromPhone(await offToken(), PHONE, allow)).toEqual({ removed: 4, heldNews: 1 });
    expect(fs.existsSync(copy())).toBe(false);
  });

  it.each(['file link', 'directory link', 'hard link', 'directory'])('reports a kept %s, which the confirmation does not cover', async (kind) => {
    const outside = inBase('outside', 'target.txt');
    write(outside, 'keep');
    const token = await offToken();
    if (kind === 'file link') fs.symlinkSync(outside, copy(), 'file');
    else if (kind === 'directory link') fs.symlinkSync(path.dirname(outside), copy(), 'junction');
    else if (kind === 'hard link') fs.linkSync(outside, copy());
    else fs.mkdirSync(copy());
    const entry = fs.lstatSync(copy());
    expect(await offToken()).toBe(token);
    const unlink = vi.spyOn(fs.promises, 'unlink');
    try {
      expect(await forgetDispatcherFromPhone(token, PHONE, allow)).toStrictEqual({ removed: 3, heldNews: 1, damagedCopiesKept: true });
      expect(unlink).not.toHaveBeenCalledWith(copy());
      expect(unlink).not.toHaveBeenCalledWith(outside);
    } finally {
      unlink.mockRestore();
    }
    expect(fs.lstatSync(copy()).ino).toBe(entry.ino);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    expect(fs.readFileSync(inBase('actions.json'), 'utf8')).toBe('{"actions":[{"id":"act_1"}]}');
  });

  it('reports a link that arrives after the confirmation is accepted', async () => {
    const outside = inBase('outside', 'target.txt');
    write(outside, 'keep');
    const token = await offToken();
    h.onRm = async (target) => { if (target === memory()) fs.symlinkSync(outside, copy(), 'file'); };
    expect(await forgetDispatcherFromPhone(token, PHONE, allow)).toStrictEqual({ removed: 3, heldNews: 1, damagedCopiesKept: true });
    expect(fs.lstatSync(copy()).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
  });

  it('leaves a copy that appears after the final check for the next confirmation', async () => {
    const token = await offToken();
    h.onRm = async (target) => { if (target === memory()) write(copy(), 'late copy'); };
    await expect(forgetDispatcherFromPhone(token, PHONE, allow)).rejects.toThrow('still there');
    expect(fs.readFileSync(copy(), 'utf8')).toBe('late copy');

    h.onRm = null;
    await forgetDispatcherFromPhone(await offToken(), PHONE, allow);
    expect(fs.existsSync(copy())).toBe(false);
  });

  it.each(['before cleanup', 'during retry'])('keeps a same-path replacement %s', async (stage) => {
    write(copy(), 'original');
    const token = await offToken();
    const replace = () => {
      fs.renameSync(copy(), replaced());
      write(copy(), 'new copy');
    };
    let targetUnlinks = 0;
    const unlink = fs.promises.unlink;
    const spy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === copy() && ++targetUnlinks === 1 && stage === 'during retry') {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return unlink(file);
    });
    const restoreSleep = _setRenameSleepForTesting(async () => { replace(); });
    if (stage === 'before cleanup') {
      h.onRm = async (target) => { if (target === memory()) replace(); };
    }
    try {
      await expect(forgetDispatcherFromPhone(token, PHONE, allow)).rejects.toThrow('still there');
      expect(targetUnlinks).toBe(stage === 'during retry' ? 1 : 0);
    } finally {
      restoreSleep();
      spy.mockRestore();
      h.onRm = null;
    }
    expect(fs.readFileSync(copy(), 'utf8')).toBe('new copy');
    expect(fs.readFileSync(replaced(), 'utf8')).toBe('original');
    await expect(forgetDispatcherFromPhone(token, PHONE, allow)).rejects.toMatchObject({ code: 'stale_state' });
    await forgetDispatcherFromPhone(await offToken(), PHONE, allow);
    expect(fs.existsSync(copy())).toBe(false);
    expect(fs.readFileSync(replaced(), 'utf8')).toBe('original');
  });
});

describe('phone reset through the configured data-directory alias', () => {
  const alias = path.join(top, 'alias');
  const second = path.join(top, 'second');
  const name = 'dispatcher-news.json.corrupt-4242-0';
  const link = (target: string) => fs.symlinkSync(target, alias, 'junction');
  const switchAlias = () => {
    fs.unlinkSync(alias);
    link(second);
  };
  const tokenFor = async () => h.enabled
    ? (await buildDispatcherSettings(PHONE))!.forgetEverything.expectedState
    : (await buildForgetConfirmation(PHONE))!.expectedState;

  const stranded = '.dispatcher-news.json.tmp-4242-7';

  it.each([false, true])('clears a stranded save through the alias with Dispatcher enabled: %s', async (enabled) => {
    h.enabled = enabled;
    link(base);
    h.base = alias;
    write(inBase(stranded), 'interrupted');
    const token = await tokenFor();
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    await forgetDispatcherFromPhone(token!, PHONE, allow);
    expect(fs.existsSync(path.join(base, stranded))).toBe(false);
    expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
    await expect(forgetDispatcherFromPhone(token!, PHONE, allow)).rejects.toMatchObject({ code: 'stale_state' });
  });

  it.each([false, true])('preserves an active configured-path save with Dispatcher enabled: %s', async (enabled) => {
    h.enabled = enabled;
    link(base);
    h.base = alias;
    await holdNews([]);
    write(inBase(stranded), 'interrupted');
    let arrived!: (file: string) => void;
    let release!: () => void;
    const staged = new Promise<string>((resolve) => { arrived = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const rename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === newsFile()) { arrived(String(from)); await held; }
      await rename(from, to);
    });
    const save = replaceFile(newsFile(), JSON.stringify({ held: [], shown: [] }), undefined);
    try {
      const live = await staged;
      await forgetDispatcherFromPhone((await tokenFor())!, PHONE, allow);
      expect(fs.existsSync(live)).toBe(true);
      expect(fs.existsSync(inBase(stranded))).toBe(false);
    } finally {
      release();
      await save;
      spy.mockRestore();
    }
  });

  it.each(['before unlink', 'during retry'])('keeps a replacement stranded file %s', async (stage) => {
    link(base);
    h.base = alias;
    const file = path.join(base, stranded);
    const moved = path.join(base, 'moved-save');
    write(file, 'original');
    const token = await tokenFor();
    const replace = () => {
      fs.renameSync(file, moved);
      write(file, 'replacement');
    };
    const unlink = fs.promises.unlink;
    let attempts = 0;
    const spy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (candidate) => {
      if (candidate === file && ++attempts === 1 && stage === 'during retry') {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      await unlink(candidate);
    });
    const restoreSleep = _setRenameSleepForTesting(async () => { replace(); });
    if (stage === 'before unlink') {
      h.onRm = async (target) => { if (target === path.join(base, 'dispatcher', 'memory')) replace(); };
    }
    try {
      await expect(forgetDispatcherFromPhone(token!, PHONE, allow)).rejects.toThrow('still there');
      expect(attempts).toBe(stage === 'during retry' ? 1 : 0);
      expect(fs.readFileSync(file, 'utf8')).toBe('replacement');
      expect(fs.readFileSync(moved, 'utf8')).toBe('original');
    } finally {
      restoreSleep();
      spy.mockRestore();
    }
  });

  it.each([false, true])('refuses a Dispatcher replacement at authorization with Dispatcher enabled: %s', async (enabled) => {
    h.enabled = enabled;
    link(base);
    h.base = alias;
    const directory = path.join(base, 'dispatcher');
    const previous = path.join(base, 'previous');
    const token = await tokenFor();
    const authorize = vi.fn(allow).mockImplementationOnce(allow).mockImplementationOnce(() => {
      fs.renameSync(directory, previous);
      write(path.join(directory, 'memory', 'index.md'), 'keep');
    });

    await expect(forgetDispatcherFromPhone(token!, PHONE, authorize)).rejects.toMatchObject({ code: 'stale_state' });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(directory, 'memory', 'index.md'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(previous, 'memory', 'index.md'), 'utf8')).toBe('# Index\n');
    expect(heldNews()).toHaveLength(1);
  });

  it('binds an otherwise empty Dispatcher folder to the phone confirmation', async () => {
    const directory = inBase('dispatcher');
    fs.rmSync(directory, { recursive: true });
    fs.mkdirSync(directory);
    const token = await tokenFor();
    fs.renameSync(directory, inBase('previous'));
    fs.mkdirSync(directory);

    await expect(forgetDispatcherFromPhone(token!, PHONE, allow)).rejects.toMatchObject({ code: 'stale_state' });
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it.each([false, true])('works with Dispatcher enabled: %s and requires a fresh token after a switch', async (enabled) => {
    h.enabled = enabled;
    link(base);
    h.base = alias;
    write(inBase(name), 'first copy');
    const original = await tokenFor();
    expect(original).toMatch(/^[0-9a-f]{64}$/);
    write(path.join(second, name), 'second copy');
    switchAlias();

    await expect(forgetDispatcherFromPhone(original!, PHONE, allow)).rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
    expect(fs.readFileSync(path.join(base, name), 'utf8')).toBe('first copy');
    expect(fs.readFileSync(path.join(second, name), 'utf8')).toBe('second copy');
    const fresh = await tokenFor();
    expect(fresh).toMatch(/^[0-9a-f]{64}$/);
    await forgetDispatcherFromPhone(fresh!, PHONE, allow);
    expect(fs.existsSync(path.join(second, name))).toBe(false);
    expect(fs.readFileSync(path.join(base, name), 'utf8')).toBe('first copy');
  });

  it('does not delete memory in a replacement root when the alias moves during removal', async () => {
    const replacement = path.join(second, 'dispatcher', 'memory', 'index.md');
    write(replacement, 'keep');
    link(base);
    h.base = alias;
    const token = await tokenFor();
    h.onRm = async (target) => {
      if (target === path.join(base, 'dispatcher', 'memory')) switchAlias();
    };

    await expect(forgetDispatcherFromPhone(token!, PHONE, allow)).rejects.toThrow('parent changed');
    expect(fs.readFileSync(replacement, 'utf8')).toBe('keep');
  });

  it.each(['empty alias', 'absent root'])('refuses a mapping change at final authorization with an %s', async (kind) => {
    fs.mkdirSync(second);
    if (kind === 'empty alias') {
      fs.mkdirSync(path.join(top, 'empty'));
      link(path.join(top, 'empty'));
    }
    h.base = alias;
    const token = await tokenFor();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const authorize = vi.fn(allow).mockImplementationOnce(allow).mockImplementationOnce(() => {
      if (kind === 'empty alias') switchAlias();
      else link(second);
    });

    await expect(forgetDispatcherFromPhone(token!, PHONE, authorize)).rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(second)).toEqual([]);
    await forgetDispatcherFromPhone((await tokenFor())!, PHONE, allow);
    expect(fs.existsSync(path.join(second, 'dispatcher', 'memory', 'index.md'))).toBe(true);
  });

  it.each([false, true])('withholds a token for a dangling alias with Dispatcher enabled: %s', async (enabled) => {
    h.enabled = enabled;
    link(second);
    h.base = alias;
    expect(await tokenFor()).toBeNull();
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(second)).toBe(false);
  });

  it('refuses a phone reset while a desktop reset is removing memory through the alias', async () => {
    write(path.join(base, name), 'first copy');
    link(base);
    h.base = alias;
    let entered!: () => void;
    let release!: () => void;
    const removing = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    h.onRm = async (target) => {
      if (target !== path.join(base, 'dispatcher', 'memory')) return;
      entered();
      await held;
    };
    const desktop = forgetEverything();
    try {
      await Promise.race([removing, desktop.then(() => { throw new Error('Desktop reset skipped memory'); })]);
      const token = await tokenFor();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      await expect(forgetDispatcherFromPhone(token!, PHONE, allow)).rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
      expect(fs.existsSync(inBase(name))).toBe(true);
    } finally {
      release();
      await desktop;
    }
    expect(fs.existsSync(inBase(name))).toBe(false);
    await forgetDispatcherFromPhone((await tokenFor())!, PHONE, allow);
  });
});

describe('a reset clears the held news of the folder the data path leads to now (#4663)', () => {
  const alias = path.join(top, 'news-alias');
  const second = path.join(top, 'news-second');
  const previous = path.join(top, 'news-previous');
  const newsIn = (dir: string) => path.join(dir, 'dispatcher-news.json');
  const bytes = (dir: string) => fs.readFileSync(newsIn(dir), 'utf8');
  const news = (held: string[], shown: string[]) => JSON.stringify({
    held: held.map((text) => ({ text, at: 1 })), shown: shown.map((text) => ({ text, at: 2 })),
  });
  const texts = (dir: string) => {
    const file = JSON.parse(bytes(dir)) as { held: Array<{ text: string }>; shown: Array<{ text: string }> };
    return { held: file.held.map((n) => n.text), shown: file.shown.map((n) => n.text) };
  };
  const topicIn = (dir: string, name: string) => path.join(dir, 'dispatcher', 'memory', 'topics', name);
  const report = (message: string) => createGroupChatDelivery()({ message, kind: 'routine' });
  const pointAlias = (target: string) => {
    if (fs.lstatSync(alias, { throwIfNoEntry: false })) fs.unlinkSync(alias);
    fs.symlinkSync(target, alias, 'junction');
  };

  /** The configured path leads to `base` until `change`, then to a second folder with news of its own. */
  function folders(change: 'alias moved' | 'folder replaced') {
    write(newsIn(second), news(['B held.'], ['B shown.']));
    write(topicIn(second, 'b.md'), 'Status: confirmed\n');
    if (change === 'alias moved') {
      pointAlias(base);
      h.base = alias;
      return { swap: () => pointAlias(second), first: base, now: second };
    }
    return { swap: () => { fs.renameSync(base, previous); fs.renameSync(second, base); }, first: previous, now: base };
  }

  const cases = (['alias moved', 'folder replaced'] as const).flatMap((change) => (['phone', 'desktop'] as const)
    .flatMap((surface) => [0, 1].map((heldBefore) => ({ change, surface, heldBefore }))));

  it.each(cases)('$surface reset after $change, $heldBefore held in the first folder', async ({ change, surface, heldBefore }) => {
    const { swap, first, now } = folders(change);
    write(newsFile(), news(heldBefore ? ['A held.'] : [], ['A shown.']));
    const stale = (await offToken())!;
    expect(heldNews()).toHaveLength(heldBefore);
    const firstBytes = bytes(h.base);
    swap();
    const secondBytes = bytes(now);

    await expect(forgetDispatcherFromPhone(stale, PHONE, allow)).rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
    expect(bytes(now)).toBe(secondBytes);
    const result = surface === 'phone'
      ? await forgetDispatcherFromPhone((await offToken())!, PHONE, allow)
      : await forgetEverything();

    expect(result).toMatchObject({ heldNews: 1 });
    expect(texts(now)).toEqual({ held: [], shown: ['B shown.'] });
    expect(fs.existsSync(topicIn(now, 'b.md'))).toBe(false);
    expect(bytes(first)).toBe(firstBytes);
    expect(fs.existsSync(topicIn(first, 'release.md'))).toBe(true);
  });

  it('refuses before erasing anything while the first folder has news that was not saved', async () => {
    const { swap } = folders('alias moved');
    const token = (await offToken())!;
    const rename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === newsIn(base)) throw new Error('disk full');
      await rename(from, to);
    });
    try {
      await report('A only.');
      await _whenNewsSavedForTesting();
    } finally {
      spy.mockRestore();
    }
    const firstBytes = bytes(base);
    swap();
    const secondBytes = bytes(second);
    const authorize = vi.fn(allow);

    expect(await offToken()).toBeNull();
    await expect(forgetDispatcherFromPhone(token, PHONE, authorize)).rejects.toMatchObject({ code: 'stale_state', statusCode: 409 });
    expect(authorize).not.toHaveBeenCalled();
    await expect(forgetEverything()).rejects.toThrow('folder changed');
    // Neither a report nor a check-in is taken for the second folder.
    await expect(report('For the second folder.')).rejects.toThrow('folder changed');
    await expect(createGroupChatDelivery()({ message: 'What changed.', kind: 'check_in' })).rejects.toThrow('folder changed');
    await _whenNewsSavedForTesting();
    expect(bytes(second)).toBe(secondBytes);
    expect(bytes(base)).toBe(firstBytes);
    expect(fs.existsSync(topicIn(second, 'b.md'))).toBe(true);
    expect(fs.existsSync(topicIn(base, 'release.md'))).toBe(true);

    // Pointed back, nothing was lost: the reset saves and clears it in its own folder.
    pointAlias(base);
    expect(heldNews().map((n) => n.text)).toEqual(['Lint is green.', 'A only.']);
    expect(await forgetEverything()).toMatchObject({ heldNews: 2 });
    expect(texts(base).held).toEqual([]);
    expect(bytes(second)).toBe(secondBytes);
  });

  it('checks the folder again after waiting for a save, before it touches the call journal', async () => {
    const { swap } = folders('alias moved');
    await offToken();
    const at = new Date().toISOString();
    const call = { callId: 'second-folder-call', startedAt: at, endedAt: at, endReason: 'in_progress' as const, turns: [{ speaker: 'person' as const, at, text: 'Synthetic update' }] };
    let arrived!: () => void;
    let release!: () => void;
    let witnessed!: () => void;
    const staged = new Promise<void>((resolve) => { arrived = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const rooted = new Promise<void>((resolve) => { witnessed = resolve; });
    const rename = fs.promises.rename;
    const renames = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === newsIn(base)) { arrived(); await held; }
      await rename(from, to);
    });
    const lstat = fs.promises.lstat;
    let lstats: { mockRestore(): void } | undefined;
    _setCallLogDepsForTesting({ enabled: () => true, memoryRoot: memory });
    try {
      h.base = second;
      await saveCallJournal(call);
      const journal = callJournalPath(memory());
      h.base = alias;
      await report('First.');
      await staged;
      // Witnessing the data folder ends by looking at the real one. After that the reset waits for the save.
      lstats = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (...args: Parameters<typeof lstat>) => {
        const stat = await lstat(...args);
        if (args[0] === base) witnessed();
        return stat;
      }) as typeof lstat);
      const refused = expect(forgetEverything()).rejects.toThrow('parent changed');
      await rooted;
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      swap();
      release();
      await refused;

      // The second folder's call was never marked as forgotten: it can still be saved.
      fs.rmSync(journal);
      await saveCallJournal(call);
      expect(fs.existsSync(journal)).toBe(true);
      expect(fs.existsSync(topicIn(second, 'b.md'))).toBe(true);
    } finally {
      release();
      lstats?.mockRestore();
      renames.mockRestore();
      _setCallLogDepsForTesting(null);
    }
  });

  it('keeps a save that was waiting for the first folder out of the second', async () => {
    const { swap } = folders('alias moved');
    await offToken();
    let arrived!: () => void;
    let release!: () => void;
    const staged = new Promise<void>((resolve) => { arrived = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const rename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === newsIn(base)) { arrived(); await held; }
      await rename(from, to);
    });
    const secondBytes = bytes(second);
    try {
      await report('First.');
      await staged;
      await report('Second.');
      swap();
      const refused = expect(forgetEverything()).rejects.toThrow('folder changed');
      expect(await offToken()).toBeNull();
      release();
      await refused;
      await _whenNewsSavedForTesting();
    } finally {
      release();
      spy.mockRestore();
    }
    // The write already under way lands where it was going; the one behind it is not written.
    expect(texts(base).held).toEqual(['Lint is green.', 'First.']);
    expect(bytes(second)).toBe(secondBytes);
    expect(fs.readdirSync(second).filter((name) => name.includes('.tmp-'))).toEqual([]);
    expect(fs.existsSync(topicIn(second, 'b.md'))).toBe(true);
  });
});
