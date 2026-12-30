/**
 * Forget everything while Clubhouse is saving to memory, and when part of it
 * can't be erased (#6754). The real erase and the real writers, on a temporary
 * base folder. `h.onRm`, `h.onRename` and `h.onMkdir` step in at the file system, so each
 * overlap happens every time instead of by luck.
 */
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'async_hooks';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

type Rm = typeof import('fs/promises').rm;
const h = vi.hoisted(() => ({
  base: '',
  onRm: null as null | ((target: string, run: () => Promise<void>) => Promise<void>),
  onRename: null as null | ((to: string) => void),
  onMkdir: null as null | ((dir: string) => Promise<void>),
  afterList: null as null | ((dir: string) => Promise<void>),
  onRead: null as null | ((file: string) => void),
  deniedListings: new Set<string>(),
  deniedStats: new Set<string>(),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const rm: Rm = (target, options) => {
    const run = () => actual.rm(target, options);
    return h.onRm ? h.onRm(String(target), run) : run();
  };
  const mkdir = (async (dir: string, options?: object) => {
    await h.onMkdir?.(String(dir));
    return actual.mkdir(dir, options);
  }) as typeof actual.mkdir;
  const refuse = (target: unknown, denied: Set<string>) => {
    if (denied.has(String(target))) throw Object.assign(new Error(`EPERM: operation not permitted, '${String(target)}'`), { code: 'EPERM' });
  };
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    refuse(args[0], h.deniedStats);
    return actual.lstat(...args);
  }) as typeof actual.lstat;
  const readdir = (async (dir: string, options?: object) => {
    refuse(dir, h.deniedListings);
    const entries = await actual.readdir(dir, options as never);
    await h.afterList?.(dir);
    return entries;
  }) as unknown as typeof actual.readdir;
  const readFile = (async (file: unknown, options?: unknown) => {
    h.onRead?.(String(file));
    return actual.readFile(file as never, options as never);
  }) as typeof actual.readFile;
  return { ...actual, rm, mkdir, lstat, readdir, readFile, default: { ...actual, rm, mkdir, lstat, readdir, readFile } };
});
vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => [] } }));
vi.mock('../agent-config', () => ({ getDurableConfig: vi.fn(async () => null) }));
vi.mock('./dispatcher-service', () => ({
  defaultDispatcherOrchestrator: () => 'claude-code',
  getDispatcherAgentId: () => 'coordinator',
  isDispatcherIdentityAgentId: (id: string) => id === 'coordinator' || id === 'chat',
  refreshDispatcherInstructions: vi.fn(async () => undefined),
}));
vi.mock('./dispatcher-channel', () => ({ CHAT_UPDATE_TAG: '[FROM:Clubhouse]', setChatDelivery: () => {} }));

import { replaceFile } from '../../util/atomic-file';
import { serialQueue } from '../../util/serial-queue';
import { forgetEverything, forgetScopeFingerprint } from './dispatcher-forget';
import { AgentCards } from './dispatcher-agent-cards';
import { MemoryWasResetError } from './dispatcher-memory-gate';
import {
  AGENT_CARD_PLACEHOLDER, DEFAULT_INDEX, ensureMemoryLayout, memoryAccessPath, memoryWrite, moveAgentPage, readAgentPage,
  writeAgentCard, writeAgentNotes, writeRemoteDispatcherCard,
} from './dispatcher-memory';
import { recordCallSummary, writeCallLog } from './dispatcher-memory-calls';
import { migrateNotesToMemory } from './dispatcher-memory-migration';
import { readDispatcherMemory } from './dispatcher-memory-reader';
import { appendTimeline } from './dispatcher-memory-timeline';
import { writeDispatcherMemory } from './dispatcher-memory-writer';
import { _resetDispatcherNewsForTesting, createGroupChatDelivery, getNewsStatePath, heldNews } from './dispatcher-news';
import { getDispatcherMemoryPath } from './dispatcher-paths';
import { searchDispatcher } from './dispatcher-search';
import { runMemoryUpkeep } from './dispatcher-upkeep';
import { _setCallLogDepsForTesting, callJournalPath, storeCallLog } from './dispatcher-voice-call-log';

/** Starts work as the rest of the app would, not as part of the reset whose delete it interrupts. */
const elsewhere = AsyncLocalStorage.snapshot();

const realRename = fs.promises.rename;
// Match fs.promises.realpath in the reset. On Windows, TEMP can contain an 8.3 alias.
const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-forget-saves-')));
afterAll(() => removeTestTempDirSync(top));

const OLD = 'said before the reset';
const memory = () => getDispatcherMemoryPath();
const inBase = (...parts: string[]) => path.join(h.base, ...parts);
const newsFile = () => inBase('dispatcher-news.json');
const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}
/** Files under the base folder, relative to it, that still hold text from before the reset. */
const oldText = () => filesUnder(h.base).filter((f) => fs.readFileSync(f, 'utf8').includes(OLD)).map((f) => path.relative(h.base, f));
/** Memory as a reset leaves it: a fresh index, empty folders, no history and no access record. */
function startedOver(): void {
  expect(filesUnder(memory()).map((f) => path.relative(memory(), f))).toEqual(['index.md']);
  expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
  expect(fs.existsSync(path.join(memory(), 'history'))).toBe(false);
  expect(fs.existsSync(memoryAccessPath(memory()))).toBe(false);
}
const cardsFor = (name = 'conductor') => new AgentCards({
  storePath: () => inBase('dispatcher-agent-cards.json'), activeDispatcherId: () => 'coordinator', dispatcherName: () => 'Dispatcher',
  isDispatcherPath: () => false, listProjects: async () => [{ path: '/p', name: 'web' }],
  listAgents: async () => [{ id: 'a1', name, color: 'indigo', createdAt: '' }] as never,
  connectedIds: async () => new Set(['a1']), isWiredToDispatcher: () => false, send: async () => 'not_running', log: () => {},
});
const longLog = (text: string) => ({
  callId: 'c1', startedAt: '2026-12-01T10:00:00Z', endedAt: '2026-12-01T10:05:00Z', endReason: 'stopped',
  turns: Array.from({ length: 60 }, () => ({ speaker: 'person' as const, at: '2026-12-01T10:00:01Z', text: `${text} `.repeat(200) })),
});
const topic = (text: string) => `Status: confirmed\nSource: test\n\n${text}\n`;
/** Runs `during` once, while the reset is deleting memory. */
function whileErasing(during: () => void): void {
  let ran = false;
  h.onRm = async (target, run) => {
    if (!ran && target === memory()) { ran = true; elsewhere(during); await pause(20); }
    await run();
  };
}

let n = 0;
beforeEach(async () => {
  await _resetDispatcherNewsForTesting();
  h.base = path.join(top, String(++n));
  fs.mkdirSync(h.base);
  const rename = fs.promises.rename.bind(fs.promises);
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    h.onRename?.(String(to));
    await rename(from, to);
  });
  await ensureMemoryLayout();
});
afterEach(() => {
  h.onRm = null;
  h.onRename = null;
  h.onMkdir = null;
  h.onRead = null;
  h.afterList = null;
  h.deniedListings.clear();
  h.deniedStats.clear();
  vi.restoreAllMocks();
  _setCallLogDepsForTesting(null);
});

describe('Forget everything while memory is being saved', () => {
  it('a card sync during the last delete neither fails the reset nor is lost', async () => {
    const cards = cardsFor();
    await cards.sync();
    let sync: Promise<void> | undefined;
    const history = path.join(memory(), 'history');
    h.onRm = async (target, run) => {
      if (target !== history || sync) return run();
      // As a recursive delete does it: the contents, then the folder, with the sync landing in between.
      for (const name of fs.readdirSync(history)) fs.rmSync(path.join(history, name), { recursive: true });
      sync = elsewhere(() => cards.sync());
      await Promise.race([sync, pause(300)]);
      fs.rmdirSync(history);
    };
    expect(await forgetEverything()).toMatchObject({ heldNews: 0 });
    expect(sync).toBeDefined();
    await sync;
    expect(await readAgentPage('conductor (web)')).toEqual({ card: AGENT_CARD_PLACEHOLDER, notes: '' });
  });

  const seedCard = () => writeAgentNotes('a', OLD);
  let page = '';
  const under: Array<[string, { prep?: () => Promise<unknown>; save: () => Promise<unknown> }]> = [
    ['a topic', { prep: () => memoryWrite('topics/t.md', topic(OLD), 'seed'), save: () => writeDispatcherMemory('topics/t.md', topic(`${OLD} again`)) }],
    ['a card', { prep: seedCard, save: () => writeAgentCard('a', 'New card') }],
    ['notes', { prep: seedCard, save: () => writeAgentNotes('a', `${OLD} again`) }],
    ['a rename', { prep: seedCard, save: () => moveAgentPage('a', 'b') }],
    ['a timeline line', { prep: () => appendTimeline({ at: new Date(), text: OLD }), save: () => appendTimeline({ at: new Date(), text: `${OLD} again` }) }],
    ['a page in parts', { save: () => writeCallLog(longLog(OLD), null) }],
    ['a summary', {
      prep: async () => { page = (await writeCallLog({ ...longLog(OLD), turns: longLog(OLD).turns.slice(0, 1) }, null)).page; },
      save: () => recordCallSummary(page, OLD),
    }],
    ['old notes being sorted', {
      prep: async () => { for (const name of ['one', 'two', 'three']) write(inBase('dispatcher', 'notes', `${name}.md`), OLD); },
      save: () => migrateNotesToMemory(),
    }],
    ['upkeep', {
      prep: async () => {
        const old = new Date(Date.now() - 90 * 86_400_000);
        for (let i = 0; i < 5; i++) {
          const file = path.join(memory(), 'topics', `s${i}.md`);
          write(file, `Status: unconfirmed\nSource: test\n\n${OLD}\n`);
          fs.utimesSync(file, old, old);
        }
      },
      save: () => runMemoryUpkeep(new Date()),
    }],
  ];
  it.each(under)('%s under way leaves nothing from before the reset', async (_name, { prep, save }) => {
    await prep?.();
    // The reset comes as the save is about to write a page, and the save goes on once it is over or had time to be.
    let reset: ReturnType<typeof forgetEverything> | undefined;
    h.onMkdir = async (dir) => {
      if (reset || dir !== memory()) return;
      reset = elsewhere(() => forgetEverything());
      await Promise.race([reset, pause(150)]);
    };
    await save();
    expect(reset).toBeDefined();
    await reset;
    expect(oldText()).toEqual([]);
    startedOver();
  });

  it('drops the saves that were waiting, then takes new ones', async () => {
    await writeAgentCard('conductor (web)', OLD);
    const cards = cardsFor();
    await cards.sync();
    const postContext = vi.fn(async () => undefined);
    _setCallLogDepsForTesting({ enabled: () => true, postCard: async () => undefined, postContext, summarize: vi.fn() });
    let held: Array<Promise<unknown>> = [];
    whileErasing(() => {
      held = [
        writeDispatcherMemory('topics/t.md', topic(OLD)),
        writeAgentCard('a', OLD),
        writeAgentNotes('a', OLD),
        runMemoryUpkeep(new Date()),
        cards.saveUserCard('a1', { owns: 'Checkout' }),
        storeCallLog(longLog(OLD)),
      ];
      for (const save of held) save.catch(() => undefined);
    });
    await forgetEverything();
    const results = await Promise.allSettled(held);
    for (const result of results.slice(0, 4)) expect((result as PromiseRejectedResult).reason).toBeInstanceOf(MemoryWasResetError);
    expect((results[4] as PromiseFulfilledResult<unknown>).value).toMatchObject({ ok: false, error: expect.stringContaining('just reset') });
    expect((results[5] as PromiseFulfilledResult<unknown>).value).toBeNull();
    expect(postContext).not.toHaveBeenCalled();
    startedOver();

    await writeDispatcherMemory('topics/t.md', topic('New decision'));
    expect((await cards.saveUserCard('a1', { owns: 'Checkout' })).ok).toBe(true);
    expect((await readDispatcherMemory('topics/t.md')).text).toContain('New decision');
    expect((await readAgentPage('conductor (web)'))?.card).toBe('Owns: Checkout');
    expect(oldText()).toEqual([]);
  });

  it('drops a card save that waited behind a card sync, and the sync still runs', async () => {
    const cards = cardsFor();
    await cards.sync();
    let sync!: Promise<void>;
    let save!: ReturnType<typeof cards.saveUserCard>;
    whileErasing(() => {
      sync = cards.sync();
      save = cards.saveUserCard('a1', { owns: 'Checkout' });
    });
    await forgetEverything();
    await sync;
    expect(await save).toMatchObject({ ok: false, error: expect.stringContaining('just reset') });
    expect((await readAgentPage('conductor (web)'))?.card).toBe(AGENT_CARD_PLACEHOLDER);
    expect((await cards.saveUserCard('a1', { owns: 'Checkout' })).ok).toBe(true);
  });

  it('keeps what is new: a line, another computer\'s card and a read made during it land after it', async () => {
    await memoryWrite('topics/t.md', topic(OLD), 'seed');
    let held!: [Promise<string>, Promise<unknown>, ReturnType<typeof readDispatcherMemory>, ReturnType<typeof searchDispatcher>];
    whileErasing(() => {
      held = [
        appendTimeline({ at: new Date(), text: 'Asked just now' }),
        writeRemoteDispatcherCard('m:x', 'Mini', 'On another computer'),
        readDispatcherMemory(),
        searchDispatcher(OLD, { scope: 'memory' as never, folders: [], stores: [] }),
      ];
    });
    await forgetEverything();
    const [line, , read, found] = await Promise.all(held);
    expect(fs.readFileSync(line, 'utf8')).toContain('Asked just now');
    expect(read.pages).not.toContain('topics/t.md');
    expect(found.memory).toEqual([]);
    expect(fs.readFileSync(memoryAccessPath(memory()), 'utf8')).not.toContain('topics/t.md');
  });

  it('finishes when the instructions wait behind a save the reset was holding', async () => {
    const queue = serialQueue();
    let start!: Promise<unknown>;
    whileErasing(() => { start = queue(() => migrateNotesToMemory()); });
    await forgetEverything(() => queue(async () => undefined));
    await start;
    startedOver();
  });
});

describe('Forget everything when part of it can\'t be erased', () => {
  const busy = (target: string) => Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${target}'`), { code: 'EBUSY' });

  it('fails, erases the rest, and a retry finishes it', async () => {
    await memoryWrite('topics/t.md', topic(OLD), 'seed');
    for (const dir of ['notes', 'notes-archive', 'notes-archive-2', 'notes-archive-3']) write(inBase('dispatcher', dir, 'n.md'), OLD);
    write(newsFile(), JSON.stringify({ held: [{ text: OLD, at: 1 }], shown: [] }));
    const stuck = inBase('dispatcher', 'notes-archive-2');
    h.onRm = async (target, run) => { if (target === stuck) throw busy(target); await run(); };
    await expect(forgetEverything()).rejects.toThrow('EBUSY');
    expect(oldText()).toEqual([path.join('dispatcher', 'notes-archive-2', 'n.md')]);
    startedOver();
    // Saves aren't held by a reset that failed.
    await writeDispatcherMemory('topics/new.md', topic('Saved meanwhile'));

    h.onRm = null;
    // The archive is found although the one before it is already gone.
    expect(await forgetEverything()).toEqual({ removed: 3, heldNews: 0 });
    expect(oldText()).toEqual([]);
    expect(fs.existsSync(stuck)).toBe(false);
    startedOver();
  });

  it('fails when memory itself is stuck, and a retry finishes it', async () => {
    await memoryWrite('topics/t.md', topic(OLD), 'seed');
    h.onRm = async (target, run) => { if (target === memory()) throw busy(target); await run(); };
    await expect(forgetEverything()).rejects.toThrow('EBUSY');
    h.onRm = null;
    await forgetEverything();
    expect(oldText()).toEqual([]);
    startedOver();
  });

  it('reports a preflight read failure after erasing the reset targets', async () => {
    const journal = callJournalPath(memory());
    write(journal, '{}');
    write(inBase('dispatcher', 'notes', 'n.md'), OLD);
    const denied = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    h.onRead = (file) => { if (file === journal) throw denied; };
    await expect(forgetEverything()).rejects.toBe(denied);
    expect(fs.existsSync(journal)).toBe(false);
    expect(fs.existsSync(inBase('dispatcher', 'notes'))).toBe(false);
    startedOver();
  });

  it('leaves a directory link target intact when removing the memory link fails', async () => {
    const outside = inBase('outside');
    const kept = path.join(outside, 'history', 'keep.txt');
    write(kept, 'keep');
    fs.rmSync(memory(), { recursive: true });
    fs.symlinkSync(outside, memory(), 'junction');
    write(inBase('dispatcher', 'notes', 'n.md'), OLD);
    const denied = busy(memory());
    h.onRm = async (target, run) => { if (target === memory()) throw denied; await run(); };

    await expect(forgetEverything()).rejects.toBe(denied);
    expect(filesUnder(outside)).toEqual([kept]);
    expect(fs.readFileSync(kept, 'utf8')).toBe('keep');
    expect(fs.existsSync(inBase('dispatcher', 'notes'))).toBe(false);
  });

  it('can replace a removed memory link with a fresh local directory', async () => {
    const outside = inBase('outside');
    const kept = path.join(outside, 'history', 'keep.txt');
    write(kept, 'keep');
    fs.rmSync(memory(), { recursive: true });
    fs.symlinkSync(outside, memory(), 'junction');

    await forgetEverything();
    expect(fs.lstatSync(memory()).isDirectory()).toBe(true);
    startedOver();
    expect(filesUnder(outside)).toEqual([kept]);
  });

  it('leaves a linked Dispatcher directory alone while clearing independent reset targets', async () => {
    const dispatcher = inBase('dispatcher');
    const outside = inBase('outside');
    fs.renameSync(dispatcher, outside);
    const kept = path.join(outside, 'notes', 'keep.txt');
    write(kept, 'keep');
    const journal = callJournalPath(memory());
    write(path.join(outside, path.basename(journal)), '{}');
    fs.symlinkSync(outside, dispatcher, 'junction');
    write(newsFile(), JSON.stringify({ held: [{ text: OLD, at: 1 }], shown: [] }));
    const before = filesUnder(outside);
    const read = vi.fn();
    h.onRead = read;

    const failure = await forgetEverything().then(() => null, (error: unknown) => error);
    expect(filesUnder(outside)).toEqual(before);
    expect(fs.readFileSync(kept, 'utf8')).toBe('keep');
    expect(read).not.toHaveBeenCalledWith(journal);
    expect(heldNews()).toEqual([]);
    expect(failure).toBeInstanceOf(Error);
  });

  it('checks the Dispatcher and fresh memory identities again before removing history', async () => {
    const dispatcher = inBase('dispatcher');
    const relocated = inBase('previous-dispatcher');
    const history = path.join(memory(), 'history', 'keep.txt');
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (to !== memoryAccessPath(memory())) return;
      // The layout save is finishing. Keep a distinct history in the replacement.
      fs.renameSync(dispatcher, relocated);
      write(history, 'keep');
    });

    await expect(forgetEverything()).rejects.toThrow('Dispatcher folder changed');
    expect(fs.readFileSync(history, 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(relocated, 'memory', 'index.md'))).toBe(true);
  });

  it('skips layout when the prior access record survives and still erases other targets', async () => {
    const access = memoryAccessPath(memory());
    const read = vi.fn();
    h.onRead = read;
    write(inBase('dispatcher', 'notes', 'n.md'), OLD);
    const denied = busy(access);
    h.onRm = async (target, run) => { if (target === access) throw denied; await run(); };

    await expect(forgetEverything()).rejects.toBe(denied);
    expect(read).not.toHaveBeenCalledWith(access);
    expect(fs.existsSync(memory())).toBe(false);
    expect(fs.existsSync(inBase('dispatcher', 'notes'))).toBe(false);
  });

  it('never reports success for something it can\'t confirm is gone', async () => {
    write(inBase('dispatcher', 'notes', 'n.md'), OLD);
    // A delete that says it worked but didn't.
    h.onRm = async (target, run) => { if (target !== inBase('dispatcher', 'notes')) await run(); };
    await expect(forgetEverything()).rejects.toThrow('still there: notes');
  });

  it('fails while held news is still on disk, and a retry clears it', async () => {
    write(newsFile(), JSON.stringify({ held: [{ text: OLD, at: 1 }], shown: [] }));
    h.onRename = (to) => { if (to === newsFile()) throw new Error('disk full'); };
    await expect(forgetEverything()).rejects.toThrow('disk full');
    expect(oldText()).toEqual(['dispatcher-news.json']);
    h.onRename = null;
    await forgetEverything();
    expect(heldNews()).toEqual([]);
    expect(oldText()).toEqual([]);
  });
});

describe('Forget everything and the save files a crash left', () => {
  /** The three single files a reset clears. */
  const files = () => [callJournalPath(memory()), memoryAccessPath(memory()), getNewsStatePath()];
  /** The name a save of `file` writes to before its rename. */
  const temp = (file: string, suffix: string) => path.join(path.dirname(file), `.${path.basename(file)}.tmp-${suffix}`);
  // A crashed run's process id can be this run's too.
  const suffixes = ['4242-7', `${process.pid}-900001`];
  const leave = () => files().flatMap((file) => suffixes.map((suffix) => {
    const left = temp(file, suffix);
    write(left, OLD);
    return left;
  }));
  const refused = () => Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY' });

  it('removes them, whichever process left them', async () => {
    const left = leave();
    expect(left).toHaveLength(6);
    // Memory, its access record and those six.
    expect(await forgetEverything()).toEqual({ removed: 8, heldNews: 0 });
    expect(left.filter((file) => fs.existsSync(file))).toEqual([]);
    expect(oldText()).toEqual([]);
    startedOver();
  });

  it('leaves every other name, other files\' saves, folders and links alone', async () => {
    const kept: string[] = [];
    for (const file of files()) {
      const base = path.basename(file);
      const dir = path.dirname(file);
      kept.push(...[
        ...['4242-7.bak', '4242-7-1', '4242-7 ', 'x4242-7', '4242-seven', 'pid-7', '0-7', '4242-0', '04242-7', '4242-07', '4242', '4242-', '-7', '4242_7', '-4242-7', '4242-7\u0661']
          // Windows drops a space at the end of a name.
          .filter((suffix) => process.platform !== 'win32' || !suffix.endsWith(' ')).map((suffix) => temp(file, suffix)),
        path.join(dir, `${base}.tmp-4242-7`),
        path.join(dir, `..${base}.tmp-4242-7`),
        path.join(dir, `.x${base}.tmp-4242-7`),
        path.join(dir, `.${base}.bak.tmp-4242-7`),
        path.join(dir, `.${base}.temp-4242-7`),
        path.join(dir, 'deeper', `.${base}.tmp-4242-7`),
        path.join(dir, `${base}.corrupt-4242-7${file === getNewsStatePath() ? '.bak' : ''}`),
      ]);
    }
    for (const dir of [h.base, inBase('dispatcher')]) {
      for (const other of ['settings.json', 'agents.json', 'projects.json', 'dispatcher-agent-cards.json']) kept.push(path.join(dir, `.${other}.tmp-4242-7`));
    }
    // Each of the three only in its own folder.
    kept.push(inBase(path.basename(temp(files()[1], '4242-7'))), inBase('dispatcher', path.basename(temp(files()[2], '4242-7'))));
    for (const file of kept) write(file, 'keep');
    const inFolders = files().map((file) => path.join(temp(file, '4242-8'), 'inside.txt'));
    for (const file of inFolders) write(file, 'keep');
    const target = inBase('elsewhere', 'target.txt');
    write(target, 'keep');
    const links = files().flatMap((file) => [temp(file, '4242-9'), temp(file, '4242-10')]);
    links.forEach((link, i) => {
      if (i % 2) fs.symlinkSync(path.dirname(target), link, 'junction');
      else fs.symlinkSync(target, link, 'file');
    });

    expect(await forgetEverything()).toEqual({ removed: 2, heldNews: 0 });
    for (const file of [...kept, ...inFolders, target]) expect(fs.readFileSync(file, 'utf8'), file).toBe('keep');
    for (const link of links) expect(fs.lstatSync(link).isSymbolicLink(), link).toBe(true);
  });

  it.each(['configured', 'resolved'] as const)('clears stranded saves through an alias while a %s save lands', async (spelling) => {
    const actual = h.base;
    h.base += '-alias';
    fs.symlinkSync(actual, h.base, 'junction');
    const left = leave();
    const news = spelling === 'configured' ? getNewsStatePath() : path.join(actual, path.basename(getNewsStatePath()));
    let arrived!: () => void;
    let release!: () => void;
    const staged = new Promise<void>((resolve) => { arrived = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === news) { arrived(); await held; }
      await realRename(from, to);
    });
    const save = replaceFile(news, JSON.stringify({ held: [], shown: [] }), undefined);
    await staged;
    const mine = () => fs.readdirSync(h.base).filter((name) => name.startsWith('.dispatcher-news.json.tmp-'));
    expect(mine()).toHaveLength(3);
    try {
      await forgetEverything();
      expect(left.filter((file) => fs.existsSync(file))).toEqual([]);
      expect(mine()).toHaveLength(1);
      startedOver();
    } finally {
      release();
      await save;
    }
    expect(mine()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(news, 'utf8'))).toEqual({ held: [], shown: [] });
  });

  it('tries again when a delete is refused for a moment', async () => {
    const [stuck] = leave();
    const unlink = fs.promises.unlink;
    let refusals = 2;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === stuck && refusals-- > 0) throw refused();
      await unlink(file);
    });
    await forgetEverything();
    expect(oldText()).toEqual([]);
  });

  it('erases a name collision while a save is waiting to create its staging file', async () => {
    const file = getNewsStatePath();
    const open = vi.spyOn(fs.promises, 'open');
    await replaceFile(file, JSON.stringify({ held: [], shown: [] }), 0o600);
    const previous = String(open.mock.calls.find(([name, flags]) => String(name).startsWith(temp(file, '')) && flags === 'wx')?.[0]);
    const counter = Number(previous.slice(previous.lastIndexOf('-') + 1));
    expect(counter).toBeGreaterThan(0);
    const collision = temp(file, `${process.pid}-${counter + 1}`);
    write(collision, OLD);
    let started!: () => void;
    let unblock!: () => void;
    const preparing = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const saving = replaceFile(file, JSON.stringify({ held: [], shown: [] }), 0o600, {
      prepare: () => { started(); return blocked; },
      check: () => {},
    }).catch((error: unknown) => error);
    await preparing;
    try {
      await forgetEverything();
      expect(fs.existsSync(collision)).toBe(false);
    } finally {
      unblock();
      await saving;
    }
    expect(await saving).toBeUndefined();
  });

  it.each(['link', 'directory'] as const)('stops retrying a delete after its parent is replaced by a %s', async (replacement) => {
    const state = memoryAccessPath(memory());
    const left = temp(state, suffixes[0]);
    const parent = path.dirname(left);
    const moved = inBase('previous');
    const other = inBase('outside');
    const replacementFile = path.join(other, path.basename(left));
    write(left, OLD);
    write(replacementFile, 'keep');
    const unlink = fs.promises.unlink;
    let tried = 0;
    const retained = replacement === 'link' ? replacementFile : left;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === left && ++tried === 1) {
        fs.renameSync(parent, moved);
        if (replacement === 'link') fs.symlinkSync(other, parent, 'junction');
        else fs.renameSync(other, parent);
        throw refused();
      }
      await unlink(file);
    });

    const failure = await forgetEverything().then(() => null, (error: unknown) => error);
    expect(tried).toBe(1);
    expect(fs.readFileSync(retained, 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(moved, path.basename(left)), 'utf8')).toBe(OLD);
    expect(failure).toBeInstanceOf(Error);
  });

  it.each([0, 1, 2])('fails when one can\'t be deleted (file %i), erases the rest, and a retry finishes it', async (i) => {
    await memoryWrite('topics/t.md', topic(OLD), 'seed');
    leave();
    const stuck = temp(files()[i], suffixes[0]);
    const unlink = fs.promises.unlink;
    const spy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === stuck) throw refused();
      await unlink(file);
    });
    await expect(forgetEverything()).rejects.toThrow('EBUSY');
    expect(oldText()).toEqual([path.relative(h.base, stuck)]);
    startedOver();
    spy.mockRestore();
    expect(await forgetEverything()).toEqual({ removed: 2, heldNews: 0 });
    expect(oldText()).toEqual([]);
  });

  it('never reports success for one a delete left behind', async () => {
    const [stuck] = leave();
    const unlink = fs.promises.unlink;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => { if (file !== stuck) await unlink(file); });
    await expect(forgetEverything()).rejects.toThrow(`still there: ${path.basename(stuck)}`);
  });

  it('counts in the confirmation exactly what the erase takes', async () => {
    const before = await forgetScopeFingerprint();
    for (const file of files()) {
      const left = temp(file, '4242-7');
      write(left, OLD);
      const present = await forgetScopeFingerprint();
      expect(present).not.toBe(before);
      write(left, `${OLD}, longer`);
      expect(await forgetScopeFingerprint()).not.toBe(present);
      fs.rmSync(left);
      expect(await forgetScopeFingerprint()).toBe(before);
      // What the erase leaves alone doesn't count.
      write(temp(file, '4242-7.bak'), OLD);
      fs.mkdirSync(temp(file, '4242-8'));
      fs.symlinkSync(path.dirname(file), temp(file, '4242-9'), 'junction');
      expect(await forgetScopeFingerprint()).toBe(before);
    }
  });

  describe('when it can\'t look for them', () => {
    beforeEach(async () => {
      const { lstat, readdir } = fs.promises;
      const refuse = (target: unknown, denied: Set<string>) => {
        if (denied.has(String(target))) throw Object.assign(new Error(`EPERM: operation not permitted, '${String(target)}'`), { code: 'EPERM' });
      };
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (...args: Parameters<typeof lstat>) => {
        refuse(args[0], h.deniedStats);
        return lstat(...args);
      }) as typeof lstat);
      vi.spyOn(fs.promises, 'readdir').mockImplementation((async (...args: Parameters<typeof readdir>) => {
        refuse(args[0], h.deniedListings);
        return readdir(...args);
      }) as typeof readdir);
      await memoryWrite('topics/t.md', topic(OLD), 'seed');
      for (const dir of ['notes', 'notes-archive', 'notes-archive-2']) write(inBase('dispatcher', dir, 'n.md'), OLD);
      write(callJournalPath(memory()), OLD);
      write(getNewsStatePath(), JSON.stringify({ held: [{ text: OLD, at: 1 }], shown: [] }));
    });

    it.each<[string, 'list' | 'stat', () => string, () => string[]]>([
      ['the base folder can\'t be listed', 'list', () => h.base, () => suffixes.map((suffix) => temp(getNewsStatePath(), suffix))],
      ['the Dispatcher folder can\'t be listed', 'list', () => inBase('dispatcher'), () => files().slice(0, 2).flatMap((file) => suffixes.map((suffix) => temp(file, suffix)))],
      ['one of them can\'t be looked at', 'stat', () => temp(files()[0], suffixes[0]), () => [temp(files()[0], suffixes[0])]],
    ])('fails when %s, still erases everything else, and a retry finishes it', async (_name, operation, denied, unseen) => {
      leave();
      const before = await forgetScopeFingerprint();
      const faults = operation === 'list' ? h.deniedListings : h.deniedStats;
      faults.add(denied());
      // A failed base listing also prevents a complete damaged-copy scan.
      const present = await forgetScopeFingerprint();
      expect(present).not.toBe(before);
      if (denied() === h.base) expect(present).toBeNull();
      expect(await forgetScopeFingerprint()).toBe(present);

      await expect(forgetEverything()).rejects.toThrow('EPERM');
      expect(oldText().sort()).toEqual(unseen().map((file) => path.relative(h.base, file)).sort());
      startedOver();

      faults.clear();
      await forgetEverything();
      expect(oldText()).toEqual([]);
      startedOver();
    });

    it('refuses to erase anything while the base folder identity cannot be inspected', async () => {
      leave();
      const before = oldText().sort();
      expect(await forgetScopeFingerprint()).toMatch(/^[0-9a-f]{64}$/);
      // Keep the listing readable while the reset cannot witness the root entry.
      h.deniedStats.add(h.base);
      expect(await forgetScopeFingerprint()).toBeNull();
      await expect(forgetEverything()).rejects.toThrow('EPERM');
      expect(oldText().sort()).toEqual(before);
      h.deniedStats.clear();
      await forgetEverything();
      expect(oldText()).toEqual([]);
      startedOver();
    });

    // Windows has no such permission, and root ignores it.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
      ['base', () => h.base],
      ['Dispatcher', () => inBase('dispatcher')],
    ] as Array<[string, () => string]>)('does the same with a real %s folder that can\'t be listed', async (_name, folder) => {
      leave();
      fs.chmodSync(folder(), 0o300);
      try {
        const fingerprint = await forgetScopeFingerprint();
        if (folder() === h.base) expect(fingerprint).toBeNull();
        else expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
        await expect(forgetEverything()).rejects.toThrow('EACCES');
      } finally { fs.chmodSync(folder(), 0o700); }
      startedOver();
      expect(oldText().filter((file) => !path.basename(file).includes('.tmp-'))).toEqual([]);
      await forgetEverything();
      expect(oldText()).toEqual([]);
    });
  });
});

describe('Forget everything and damaged news copies', () => {
  const copy = (suffix: string) => `${newsFile()}.corrupt-${suffix}`;

  it('deletes copies through the configured data-directory alias', async () => {
    const original = h.base;
    const alias = original + '-alias';
    fs.symlinkSync(original, alias, 'junction');
    h.base = alias;
    write(copy('4242-0'), OLD);
    const folder = copy('4242-1');
    fs.mkdirSync(folder);

    await forgetEverything();
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(copy('4242-0'))).toBe(false);
    expect(fs.lstatSync(folder).isDirectory()).toBe(true);
    startedOver();
  });

  it('refuses a dangling data-directory alias and allows a genuinely absent root', async () => {
    const target = h.base + '-missing';
    const alias = h.base + '-alias';
    fs.symlinkSync(target, alias, 'junction');
    h.base = alias;
    await expect(forgetEverything()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(false);

    fs.unlinkSync(alias);
    await forgetEverything();
    startedOver();
  });

  it('refuses an alias switch during an empty damaged-copy scan', async () => {
    const original = h.base;
    const alias = original + '-alias';
    const replacement = original + '-replacement';
    const keep = path.join(replacement, 'dispatcher', 'notes', 'keep.md');
    write(keep, 'keep');
    fs.symlinkSync(original, alias, 'junction');
    h.base = alias;
    h.afterList = async (dir) => {
      if (dir !== original) return;
      h.afterList = null;
      fs.unlinkSync(alias);
      fs.symlinkSync(replacement, alias, 'junction');
    };

    await expect(forgetEverything()).rejects.toThrow('parent changed');
    expect(fs.readFileSync(keep, 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(original, 'dispatcher', 'memory', 'index.md'))).toBe(true);
    await forgetEverything();
    expect(fs.existsSync(keep)).toBe(false);
  });

  it.each(['dispatcher-news.json.corrupt-4242-0', '.dispatcher-news.json.tmp-4242-7'])('checks the alias again on unlink retry for %s', async (name) => {
    const original = h.base;
    const alias = original + '-alias';
    const replacement = original + '-replacement';
    const first = path.join(original, name);
    const second = path.join(replacement, name);
    write(first, OLD);
    write(second, 'other copy');
    fs.symlinkSync(original, alias, 'junction');
    h.base = alias;
    const unlink = fs.promises.unlink;
    const spy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === first) {
        fs.unlinkSync(alias);
        fs.symlinkSync(replacement, alias, 'junction');
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      await unlink(file);
    });

    await expect(forgetEverything()).rejects.toThrow('parent changed');
    expect(spy.mock.calls.filter(([file]) => file === first)).toHaveLength(1);
    expect(fs.readFileSync(first, 'utf8')).toBe(OLD);
    expect(fs.readFileSync(second, 'utf8')).toBe('other copy');
    await forgetEverything();
    expect(fs.existsSync(second)).toBe(false);
    expect(fs.readFileSync(first, 'utf8')).toBe(OLD);
  });

  it.each(['memory walk', 'copy scan'])('includes news set aside during the %s in the same confirmation', async (stage) => {
    // Reading a directory fails. The next read can recover the damaged file.
    fs.mkdirSync(newsFile());
    h.afterList = async (dir) => {
      if (dir !== (stage === 'memory walk' ? memory() : h.base)) return;
      h.afterList = null;
      fs.rmdirSync(newsFile());
      write(newsFile(), `{${OLD}`);
      if (stage === 'copy scan') {
        await createGroupChatDelivery()({ message: 'Build passed.', from: 'api', kind: 'routine' });
      }
    };
    const during = await forgetScopeFingerprint();
    const copies = fs.readdirSync(h.base).filter((name) => name.startsWith('dispatcher-news.json.corrupt-'));
    expect(copies).toHaveLength(1);
    expect(heldNews()).toHaveLength(stage === 'copy scan' ? 1 : 0);
    expect(during).toBe(await forgetScopeFingerprint());
    fs.unlinkSync(inBase(copies[0]));
    expect(await forgetScopeFingerprint()).not.toBe(during);
  });

  it.each(['memory walk', 'copy scan'])('includes a report held during the %s in the confirmation scope', async (stage) => {
    const before = await forgetScopeFingerprint();
    h.afterList = async (dir) => {
      if (dir !== (stage === 'memory walk' ? memory() : h.base)) return;
      h.afterList = null;
      await createGroupChatDelivery()({ message: 'Build passed.', from: 'api', kind: 'routine' });
    };
    const during = await forgetScopeFingerprint();
    expect(heldNews()).toHaveLength(1);
    expect(during).not.toBe(before);
    expect(during).toBe(await forgetScopeFingerprint());
  });

  it.each(['4242-100', '8640000000000001-0', '9999999999999999999999-1'])('ignores impossible suffix %s', async (suffix) => {
    const before = await forgetScopeFingerprint();
    write(copy(suffix), 'keep');
    expect.soft(await forgetScopeFingerprint()).toBe(before);
    write(copy('8640000000000000-99'), OLD);
    expect(await forgetEverything()).toStrictEqual({ removed: 3, heldNews: 0 });
    expect(fs.existsSync(copy('8640000000000000-99'))).toBe(false);
    expect(fs.existsSync(copy(suffix))).toBe(true);
  });

  it.each(['discovery', 'first unlink', 'retry'])('keeps a hard link present at %s', async (stage) => {
    const file = copy('4242-0');
    const link = () => fs.linkSync(file, inBase('other'));
    const before = await forgetScopeFingerprint();
    write(file, 'keep');
    if (stage === 'discovery') {
      link();
      expect.soft(await forgetScopeFingerprint()).toBe(before);
    }
    if (stage === 'first unlink') whileErasing(link);
    const unlink = fs.promises.unlink;
    let attempts = 0;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      if (target === file && ++attempts === 1 && stage === 'retry') {
        link();
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      await unlink(target);
    });
    expect(await forgetEverything()).toStrictEqual({ removed: 2, heldNews: 0, damagedCopiesKept: true });
    expect(attempts).toBe(stage === 'retry' ? 1 : 0);
    expect(fs.lstatSync(file).nlink).toBe(2);
  });

  it('reports a base folder swapped between listing and inspecting the first copy', async () => {
    const file = copy('4242-0');
    const moved = h.base + '-previous';
    write(file, OLD);
    h.afterList = async (dir) => {
      if (dir !== h.base) return;
      h.afterList = null;
      fs.renameSync(dir, moved);
      fs.mkdirSync(dir);
    };
    await expect(forgetEverything()).rejects.toThrow('parent changed');
    expect(fs.readFileSync(path.join(moved, path.basename(file)), 'utf8')).toBe(OLD);
  });

  it('removes existing copies and the copy made during the reset', async () => {
    const before = await forgetScopeFingerprint();
    const existing = copy('4242-0');
    write(existing, OLD);
    expect.soft(await forgetScopeFingerprint()).not.toBe(before);
    await _resetDispatcherNewsForTesting();
    write(newsFile(), `{${OLD}`);

    expect(await forgetEverything()).not.toHaveProperty('damagedCopiesKept');
    expect(fs.existsSync(newsFile())).toBe(false);
    expect(fs.readdirSync(h.base).filter((name) => name.startsWith('dispatcher-news.json.corrupt-'))).toEqual([]);
  });

  it('keeps similar names, nested copies, folders and links', async () => {
    const removed = copy('4242-1');
    const target = inBase('outside', path.basename(removed));
    const kept = [target, path.join(copy('4242-2'), 'inside.txt'),
      ...['4242', '4242-03', '04242-3', '4242-3.bak', '4242-3-4', '4242-x'].map(copy),
      inBase('other.json.corrupt-4242-3')];
    write(removed, OLD);
    for (const file of kept) write(file, 'keep');
    const directoryLink = copy('4242-4');
    const fileLink = copy('4242-5');
    fs.symlinkSync(path.dirname(target), directoryLink, 'junction');
    fs.symlinkSync(target, fileLink, 'file');

    expect(await forgetEverything()).toStrictEqual({ removed: 3, heldNews: 0, damagedCopiesKept: true });
    expect.soft(fs.existsSync(removed)).toBe(false);
    for (const file of kept) expect(fs.readFileSync(file, 'utf8'), file).toBe('keep');
    for (const link of [directoryLink, fileLink]) expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  /** The unsafe kinds of entry that can carry a damaged copy's name. What a link points at is `outside`. */
  const unsafe: Array<[string, (file: string, outside: string) => void]> = [
    ['a file link', (file, outside) => fs.symlinkSync(outside, file, 'file')],
    ['a directory link', (file, outside) => fs.symlinkSync(path.dirname(outside), file, 'junction')],
    ['a dangling link', (file, outside) => fs.symlinkSync(`${outside}-missing`, file, 'file')],
    ['a hard link', (file, outside) => fs.linkSync(outside, file)],
    ['a directory', (file) => fs.mkdirSync(file)],
  ];

  it.each(unsafe)('says %s was kept, without following or removing it', async (_kind, make) => {
    const outside = inBase('outside', 'target.txt');
    write(outside, 'keep');
    const before = await forgetScopeFingerprint();
    const file = copy('4242-0');
    make(file, outside);
    const entry = fs.lstatSync(file);
    expect(await forgetScopeFingerprint()).toBe(before);
    const read = vi.fn();
    h.onRead = read;
    const unlink = vi.spyOn(fs.promises, 'unlink');

    expect(await forgetEverything()).toStrictEqual({ removed: 2, heldNews: 0, damagedCopiesKept: true });
    expect(fs.lstatSync(file).ino).toBe(entry.ino);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    for (const touched of [file, outside]) {
      expect(read).not.toHaveBeenCalledWith(touched);
      expect(unlink).not.toHaveBeenCalledWith(touched);
    }
  });

  it.each(unsafe)('says so when %s arrives after the copies were listed', async (_kind, make) => {
    const outside = inBase('outside', 'target.txt');
    write(outside, 'keep');
    const file = copy('4242-0');
    whileErasing(() => make(file, outside));

    expect(await forgetEverything()).toStrictEqual({ removed: 2, heldNews: 0, damagedCopiesKept: true });
    expect(fs.lstatSync(file)).toBeDefined();
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
  });

  it.each(['first unlink', 'retry'])('says so when a copy becomes a link at the %s', async (stage) => {
    const file = copy('4242-0');
    const outside = inBase('outside', 'target.txt');
    write(file, OLD);
    write(outside, 'keep');
    const swap = () => {
      fs.rmSync(file);
      fs.symlinkSync(outside, file, 'file');
    };
    if (stage === 'first unlink') whileErasing(swap);
    const unlink = fs.promises.unlink;
    let attempts = 0;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      if (target === file && ++attempts === 1 && stage === 'retry') {
        swap();
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      await unlink(target);
    });

    expect(await forgetEverything()).toStrictEqual({ removed: 2, heldNews: 0, damagedCopiesKept: true });
    expect(attempts).toBe(stage === 'retry' ? 1 : 0);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
  });

  it('says nothing about an entry that is gone by the last look', async () => {
    const file = copy('4242-0');
    fs.mkdirSync(file);
    whileErasing(() => fs.rmdirSync(file));
    expect(await forgetEverything()).toStrictEqual({ removed: 2, heldNews: 0 });
  });

  it('still fails on a copy it could not delete while another is kept', async () => {
    const stuck = copy('4242-0');
    write(stuck, OLD);
    fs.mkdirSync(copy('4242-1'));
    const unlink = fs.promises.unlink;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === stuck) throw new Error('Delete refused');
      await unlink(file);
    });
    await expect(forgetEverything()).rejects.toThrow('Delete refused');
  });

  it.each(['refused', 'left behind'] as const)('reports a copy that is %s and erases the rest', async (mode) => {
    const stuck = copy('4242-0');
    const other = copy('4242-1');
    write(stuck, OLD);
    write(other, OLD);
    const unlink = fs.promises.unlink;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file !== stuck) await unlink(file);
      else if (mode === 'refused') throw new Error('Delete refused');
    });

    await expect(forgetEverything()).rejects.toThrow(mode === 'refused' ? 'Delete refused' : 'still there');
    expect(fs.readFileSync(stuck, 'utf8')).toBe(OLD);
    expect(fs.existsSync(other)).toBe(false);
    startedOver();
  });

  it('checks the base folder again before the next deletion', async () => {
    const first = copy('4242-0');
    const second = copy('4242-1');
    const moved = `${h.base}-previous`;
    const replacement = `${h.base}-replacement`;
    write(first, OLD);
    write(second, OLD);
    write(path.join(replacement, path.basename(second)), 'keep');
    const unlink = fs.promises.unlink;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      await unlink(file);
      if (file === first) {
        fs.renameSync(h.base, moved);
        fs.renameSync(replacement, h.base);
      }
    });

    await expect(forgetEverything()).rejects.toThrow('parent changed');
    expect(fs.readFileSync(second, 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(moved, path.basename(second)), 'utf8')).toBe(OLD);
  });
});
