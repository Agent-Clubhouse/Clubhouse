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
  return { ...actual, rm, default: { ...actual, rm } };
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

import { buildDispatcherSettings, buildForgetConfirmation, forgetDispatcherFromPhone } from './mobile-dispatcher-settings';
import { _resetDispatcherNewsForTesting, _whenNewsSavedForTesting, heldNews } from './dispatcher/dispatcher-news';
import { DEFAULT_INDEX, writeRemoteDispatcherCard } from './dispatcher/dispatcher-memory';
import { getDispatcherMemoryPath } from './dispatcher/dispatcher-paths';

h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-forget-scope-'));
afterAll(() => removeTestTempDirSync(h.base));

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
  h.enabled = false; h.switches = 0; h.onRm = null; h.newsReadFailures = 0;
  await _resetDispatcherNewsForTesting();
  fs.rmSync(h.base, { recursive: true, force: true });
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
    expect(authorize).toHaveBeenCalledOnce();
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
    expect(await forgetDispatcherFromPhone(token, PHONE, allow)).toEqual({ removed: 3, heldNews: 1 });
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
