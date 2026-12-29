import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({ base: '' }));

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
vi.mock('./dispatcher-channel', () => ({
  CHAT_UPDATE_TAG: '[FROM:Clubhouse]',
  setChatDelivery: () => {},
}));

import { forgetEverything, forgetScopeFingerprint, getForgetGeneration } from './dispatcher-forget';
import { refreshDispatcherInstructions } from './dispatcher-service';
import { _resetDispatcherNewsForTesting, _whenNewsSavedForTesting, heldNews } from './dispatcher-news';
import { DEFAULT_INDEX, memoryAccessPath, memoryWrite, readMemoryAccess, recordMemoryRead } from './dispatcher-memory';
import { getDispatcherMemoryPath, getDispatcherPath } from './dispatcher-paths';
import { _setCallLogDepsForTesting, callJournalPath, recoverInterruptedCall, saveCallJournal, storeCallLog } from './dispatcher-voice-call-log';
import type { VoiceCallLog } from '../voice/voice-call-log';

h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-forget-test-'));
afterAll(() => removeTestTempDirSync(h.base));

const memory = () => getDispatcherMemoryPath();
const inBase = (...parts: string[]) => path.join(h.base, ...parts);
const newsFile = () => inBase('dispatcher-news.json');

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Every file under the base folder with its content, except memory, the old notes and the news state. */
function everythingElse(): Record<string, string> {
  const out: Record<string, string> = {};
  const skip = new Set([memory(), path.join(getDispatcherPath(), 'notes'), newsFile()]);
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (skip.has(full) || entry.name.startsWith('notes-archive')) continue;
      if (entry.isDirectory()) walk(full);
      // Forward slashes on every platform, so the keys compare with the literals below.
      else out[path.relative(h.base, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(h.base);
  return out;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await _resetDispatcherNewsForTesting();
  fs.rmSync(h.base, { recursive: true, force: true });
  fs.mkdirSync(h.base, { recursive: true });

  // Memory, as #3038 lays it out, and memory from before it.
  write(path.join(memory(), 'index.md'), '# Index\n- agents/webapp-lead.md\n');
  write(path.join(memory(), 'agents', 'webapp-lead.md'), '## Card\nOwns checkout.\n');
  write(path.join(memory(), 'timeline', '2026-11-08.md'), '- 09:00 checkout fixed\n');
  write(path.join(memory(), 'topics', 'release.md'), 'Status: confirmed\n');
  write(inBase('dispatcher', 'notes-archive', 'old.md'), 'old notes\n');
  write(inBase('dispatcher', 'notes-archive-2', 'older.md'), 'older notes\n');
  write(inBase('dispatcher', 'notes', 'unsorted.md'), 'never sorted\n');
  write(newsFile(), JSON.stringify({ held: [{ text: 'Lint is green.', at: 1 }, { text: 'Docs merged.', at: 2 }], shown: [{ text: 'Shown.', at: 3 }] }));

  // What must stay: both agents and their instructions, connections and links, Actions, cards' state.
  write(inBase('dispatcher', '.clubhouse', 'agents.json'), '[{"id":"coordinator","name":"Rosie"}]');
  write(inBase('dispatcher', 'CLAUDE.md'), 'instructions\n');
  write(inBase('dispatcher-chat', '.clubhouse', 'agents.json'), '[{"id":"chat","name":"Rosie"}]');
  write(inBase('dispatcher-connections.json'), '{"links":[{"from":"a","to":"b"}]}');
  write(inBase('dispatcher-connections.pending-removals.json'), '[]');
  write(inBase('actions.json'), '{"actions":[{"id":"act_1","name":"Every weekday at 9"}]}');
  write(inBase('dispatcher-agent-cards.json'), '{"agents":{}}');
});

describe('Forget everything (#3046)', () => {
  it('erases the call journal and prevents queued saves, recovery and the final sink from restoring the forgotten call', async () => {
    const summarize = vi.fn();
    _setCallLogDepsForTesting({ enabled: () => true, memoryRoot: memory, summarize, postCard: vi.fn() });
    const log: VoiceCallLog = {
      callId: 'forgotten-live-call', startedAt: '2026-12-07T14:00:00Z', endedAt: '2026-12-07T14:01:00Z', endReason: 'in_progress',
      turns: [{ speaker: 'person', at: '2026-12-07T14:00:01Z', text: 'Forget these words.' }],
    };
    try {
      await saveCallJournal(log);
      expect(fs.existsSync(callJournalPath())).toBe(true);
      const queued = saveCallJournal(log);
      expect(await forgetEverything()).toEqual({ removed: 5, heldNews: 2 });
      await queued;
      expect(fs.existsSync(callJournalPath())).toBe(false);
      await saveCallJournal(log);
      expect(fs.existsSync(callJournalPath())).toBe(false);
      expect(await recoverInterruptedCall()).toBeNull();
      expect(await storeCallLog({ ...log, endReason: 'stopped' })).toBeNull();
      expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
      expect(fs.existsSync(path.join(memory(), 'calls'))).toBe(false);
      expect(summarize).not.toHaveBeenCalled();
    } finally {
      _setCallLogDepsForTesting(null);
    }
  });

  it('clears all versions and the access record as well as current memory', async () => {
    await memoryWrite('topics/release.md', 'Status: confirmed\nSource: pm\n\nFirst', 'agent tool', memory());
    await memoryWrite('topics/release.md', 'Status: confirmed\nSource: pm\n\nSecond', 'agent tool', memory());
    await recordMemoryRead('topics/release.md', memory());
    expect(fs.existsSync(path.join(memory(), 'history'))).toBe(true);
    expect(Object.keys(await readMemoryAccess(memory()))).toContain('topics/release.md');
    await forgetEverything();
    expect(fs.existsSync(path.join(memory(), 'history'))).toBe(false);
    expect(fs.existsSync(memoryAccessPath(memory()))).toBe(false);
    expect(await readMemoryAccess(memory())).toEqual({});
    // Saves and reads go on once memory is reset, before the instructions are written: theirs are kept (#6754).
    await forgetEverything(() => recordMemoryRead('index.md', memory()));
    expect(Object.keys(await readMemoryAccess(memory()))).toEqual(['index.md']);
    expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
  });

  it('clears memory, old notes and held news, and leaves agents, connections and Actions', async () => {
    const kept = everythingElse();
    expect(Object.keys(kept)).toEqual(expect.arrayContaining([
      'dispatcher/.clubhouse/agents.json', 'dispatcher-chat/.clubhouse/agents.json', 'dispatcher-connections.json', 'actions.json',
    ]));

    const result = await forgetEverything();

    expect(result).toEqual({ removed: 4, heldNews: 2 });
    // Memory starts over with a fresh index and empty folders.
    expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
    for (const sub of ['agents', 'timeline', 'topics']) expect(fs.readdirSync(path.join(memory(), sub))).toEqual([]);
    expect(fs.existsSync(inBase('dispatcher', 'notes'))).toBe(false);
    expect(fs.existsSync(inBase('dispatcher', 'notes-archive'))).toBe(false);
    expect(fs.existsSync(inBase('dispatcher', 'notes-archive-2'))).toBe(false);

    // Held news goes; open requests and what was shown stay.
    expect(heldNews()).toEqual([]);
    await _whenNewsSavedForTesting();
    expect(JSON.parse(fs.readFileSync(newsFile(), 'utf8'))).toMatchObject({ held: [], shown: [{ text: 'Shown.' }] });

    // Nothing else changed.
    expect(everythingElse()).toEqual(kept);
    // The instructions carry the empty index from now on.
    expect(refreshDispatcherInstructions).toHaveBeenCalledTimes(1);
  });

  it('works with nothing to forget', async () => {
    fs.rmSync(memory(), { recursive: true, force: true });
    for (const dir of ['notes', 'notes-archive', 'notes-archive-2']) fs.rmSync(inBase('dispatcher', dir), { recursive: true, force: true });
    fs.rmSync(newsFile());
    expect(await forgetEverything()).toEqual({ removed: 0, heldNews: 0 });
    expect(fs.readFileSync(path.join(memory(), 'index.md'), 'utf8')).toBe(DEFAULT_INDEX);
  });

  it('still clears memory when the instructions can\'t be written again', async () => {
    vi.mocked(refreshDispatcherInstructions).mockRejectedValueOnce(new Error('disk full'));
    const result = await forgetEverything();
    expect(result.removed).toBe(4);
    expect(fs.existsSync(path.join(memory(), 'topics', 'release.md'))).toBe(false);
  });
});

describe('what a phone\'s confirmation is bound to (#3206)', () => {
  it('moves when the live call journal appears, changes or is removed', async () => {
    const file = callJournalPath(memory());
    const base = await forgetScopeFingerprint();
    write(file, 'first transcript');
    const present = await forgetScopeFingerprint();
    expect(present).not.toBe(base);
    write(file, 'a longer transcript');
    expect(await forgetScopeFingerprint()).not.toBe(present);
    fs.rmSync(file);
    expect(await forgetScopeFingerprint()).toBe(base);
  });

  it('counts every Forget everything', async () => {
    const before = getForgetGeneration();
    await forgetEverything();
    expect(getForgetGeneration()).toBe(before + 1);
  });
  /** Held news as another check-in delivery would leave it: the state file rewritten, read again. */
  async function holdNews(held: Array<{ text: string; at: number }>): Promise<void> {
    await _resetDispatcherNewsForTesting();
    write(newsFile(), JSON.stringify({ held, shown: [{ text: 'Shown.', at: 3 }] }));
  }
  const later = (file: string) => { const t = new Date(Date.now() + 120_000); fs.utimesSync(file, t, t); };

  it('binds to everything Forget everything erases: unchanged reads the same, and each part alone moves it (#4663)', async () => {
    const base = await forgetScopeFingerprint();
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await forgetScopeFingerprint()).toBe(base);

    // Only held news.
    await holdNews([{ text: 'Lint is green.', at: 1 }, { text: 'Docs merged.', at: 2 }, { text: 'Deploy done.', at: 4 }]);
    const news = await forgetScopeFingerprint();
    expect(news).not.toBe(base);
    // Same count, different news.
    await holdNews([{ text: 'Lint is green.', at: 1 }, { text: 'Something else.', at: 2 }]);
    expect(await forgetScopeFingerprint()).not.toBe(news);
    await holdNews([{ text: 'Lint is green.', at: 1 }, { text: 'Docs merged.', at: 2 }]);
    expect(await forgetScopeFingerprint()).toBe(base);

    // Only the old notes: a rewrite of the same size, and a new file.
    const notes = inBase('dispatcher', 'notes', 'unsorted.md');
    write(notes, 'NEVER SORTED\n');
    later(notes);
    const notesChanged = await forgetScopeFingerprint();
    expect(notesChanged).not.toBe(base);
    write(inBase('dispatcher', 'notes', 'added.md'), 'x');
    expect(await forgetScopeFingerprint()).not.toBe(notesChanged);
  });

  it('moves when only a notes archive changes, or a new archive appears', async () => {
    const base = await forgetScopeFingerprint();
    const archived = inBase('dispatcher', 'notes-archive-2', 'older.md');
    write(archived, 'OLDER NOTES\n');
    later(archived);
    const changed = await forgetScopeFingerprint();
    expect(changed).not.toBe(base);
    write(inBase('dispatcher', 'notes-archive-3', 'newest.md'), 'archived again\n');
    expect(await forgetScopeFingerprint()).not.toBe(changed);
  });

  it('moves when memory or its access record changes, and ignores what Forget everything keeps', async () => {
    const base = await forgetScopeFingerprint();
    write(inBase('dispatcher-connections.json'), '{"links":[]}');
    write(inBase('actions.json'), '{"actions":[]}');
    write(inBase('dispatcher', 'CLAUDE.md'), 'other instructions\n');
    expect(await forgetScopeFingerprint()).toBe(base);
    await recordMemoryRead('index.md', memory());
    const access = await forgetScopeFingerprint();
    expect(access).not.toBe(base);
    write(path.join(memory(), 'topics', 'release.md'), 'Status: shipped\n');
    expect(await forgetScopeFingerprint()).not.toBe(access);
  });

  it('reads a missing scope without throwing, and differently from a present one', async () => {
    const present = await forgetScopeFingerprint();
    for (const dir of ['memory', 'notes', 'notes-archive', 'notes-archive-2']) fs.rmSync(inBase('dispatcher', dir), { recursive: true, force: true });
    fs.rmSync(memory(), { recursive: true, force: true });
    await holdNews([]);
    const empty = await forgetScopeFingerprint();
    expect(empty).toMatch(/^[0-9a-f]{64}$/);
    expect(empty).not.toBe(present);
  });
});
