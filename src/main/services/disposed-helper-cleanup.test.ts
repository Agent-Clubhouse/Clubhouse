import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';

const W = vi.hoisted(() => ({
  agents: new Map<string, DurableAgentConfig[]>(),
  unreadable: new Set<string>(),
  /** Read, but not all of it: from the backup, or with a row that can't be used. */
  partial: new Set<string>(),
  registered: [] as string[],
  listFails: false,
  /** Project paths whose archive can't be written. */
  archiveFails: new Set<string>(),
  removed: [] as Array<[string, string]>,
  dispatcherHelpers: '',
  /** What the archive of a project holds; an error when it can't be read. */
  archives: new Map<string, DurableAgentConfig[] | Error>(),
  retained: [] as Array<Record<string, number>>,
  isUnlisted: null as null | ((id: string) => Promise<boolean>),
  /** Project paths whose archive is damaged. */
  damaged: new Set<string>(),
  listener: null as null | ((event: { type: string; agentId?: string; projectPath?: string }) => void),
  userData: '',
}));

vi.mock('electron', () => ({ app: { getPath: () => W.userData } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({
  list: async () => { if (W.listFails) throw new Error('projects.json unreadable'); return W.registered.map((p) => ({ path: p })); },
}));
vi.mock('./app-event-bus', () => ({
  onAppEvent: (l: typeof W.listener) => { W.listener = l; return () => { W.listener = null; }; },
}));
vi.mock('./connection-grants', () => ({ forgetConnectionAgent: vi.fn(), forgetConnectionAgents: vi.fn() }));
vi.mock('./connection-grants-store', () => ({ listAllConnectionDirections: () => [] }));
vi.mock('./agent-config', () => ({
  projectKey: async (p: string) => p.replace(/[\\/]+$/, ''),
  peekDurableConfigsComplete: async (p: string) => (W.unreadable.has(p)
    ? { agents: [], complete: false }
    : { agents: W.agents.get(p.replace(/[\\/]+$/, '')) ?? [], complete: !W.partial.has(p) }),
}));
vi.mock('./agent-runtime/chat-transcript-retention', () => ({ retainArchivedChats: async (helpers: Map<string, number>, isUnlisted: typeof W.isUnlisted) => { W.retained.push(Object.fromEntries(helpers)); W.isUnlisted = isUnlisted; } }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ getDispatcherHelpersPath: () => W.dispatcherHelpers }));
vi.mock('./disposed-helper-archive', async (original) => ({
  ...await original<typeof import('./disposed-helper-archive')>(),
  archiveHelpers: async (p: string, ids: string[]) => {
    if (W.archiveFails.has(p)) throw new Error('ENOSPC');
    W.agents.set(p, (W.agents.get(p) ?? []).filter((a) => !ids.includes(a.id)));
    W.removed.push(...ids.map((id): [string, string] => [p, id]));
    return ids;
  },
  readHelperArchive: async (p: string) => {
    const rows = W.archives.get(p) ?? [];
    if (rows instanceof Error) throw rows;
    return { entries: rows.map((agent) => ({ archivedAt: '', agent })), whole: !W.damaged.has(p) };
  },
}));

import {
  archiveOldDisposedHelpers,
  removeDisposedHelpersOf,
  removeOrphanedDisposedHelpers,
  removeOrphanedDisposedHelpersOnce,
  retainDisposedHelperChats,
  startDisposedHelperCleanup,
} from './disposed-helper-cleanup';
import { appLog } from './log-service';

const A = path.join('/work', 'alpha');
const B = path.join('/work', 'beta');
const DISPOSED = '2026-11-01T00:00:00Z';
const row = (id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({ id, name: id, color: 'teal', ...extra } as DurableAgentConfig);
const ids = (p: string) => (W.agents.get(p) ?? []).map((a) => a.id);

beforeEach(() => {
  W.agents.clear();
  W.unreadable.clear();
  W.partial.clear();
  W.registered = [A, B];
  W.removed = [];
  W.listFails = false;
  W.archiveFails.clear();
  W.archives.clear();
  W.retained = [];
  W.damaged.clear();
  W.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'disposed-cleanup-'));
  W.dispatcherHelpers = path.join(W.userData, 'dispatcher-helpers');
});

afterEach(() => {
  removeTestTempDirSync(W.userData);
});

describe('removeDisposedHelpersOf (#3186)', () => {
  it('removes a deleted orchestrator\'s disposed helpers in its project and others, and theirs, keeping live and unrelated rows', async () => {
    W.agents.set(A, [
      row('other-lead'),
      row('h1', { parentAgentId: 'lead', disposedAt: DISPOSED }),
      row('h2', { parentAgentId: 'lead' }), // live: delete releases it, never removed here
      row('h3', { parentAgentId: 'other-lead', disposedAt: DISPOSED }),
      row('h1-child', { parentAgentId: 'h1', disposedAt: DISPOSED }),
    ]);
    W.agents.set(B, [
      row('x1', { parentAgentId: 'lead', parentProjectPath: A, disposedAt: DISPOSED }),
      // Same id, but its parent is a `lead` in beta, which isn't the one deleted.
      row('x2', { parentAgentId: 'lead', disposedAt: DISPOSED }),
      row('lead'),
    ]);
    expect(await removeDisposedHelpersOf(A, 'lead')).toBe(3);
    expect(ids(A)).toEqual(['other-lead', 'h2', 'h3']);
    expect(ids(B)).toEqual(['x2', 'lead']);
  });

  it.each([['the same project', A], ['another', B]])('keeps one a helper still in use, in %s, names as its orchestrator, and those above it', async (_name, home) => {
    W.agents.set(A, [
      row('mid', { parentAgentId: 'lead', disposedAt: DISPOSED }), row('low', { parentAgentId: 'mid', disposedAt: DISPOSED }),
      row('free', { parentAgentId: 'lead', disposedAt: DISPOSED }),
    ]);
    W.agents.set(home, [...W.agents.get(home) ?? [], row('live', { parentAgentId: 'low', ...(home !== A && { parentProjectPath: A }) })]);
    expect(await removeDisposedHelpersOf(A, 'lead')).toBe(1);
    expect(await removeOrphanedDisposedHelpers()).toEqual({ removed: 0, complete: true });
    expect(W.removed).toEqual([[A, 'free']]);
  });

  it('does nothing while the orchestrator is still there, as when a helper is only disposed', async () => {
    W.agents.set(A, [row('lead', { disposedAt: DISPOSED }), row('h1', { parentAgentId: 'lead', disposedAt: DISPOSED })]);
    expect(await removeDisposedHelpersOf(A, 'lead')).toBe(0);
    expect(W.removed).toEqual([]);
  });

  it('does nothing when the orchestrator\'s project can\'t be read, and skips another unreadable project', async () => {
    W.agents.set(A, [row('h1', { parentAgentId: 'lead', disposedAt: DISPOSED })]);
    W.unreadable.add(A);
    expect(await removeDisposedHelpersOf(A, 'lead')).toBe(0);
    W.unreadable.clear();
    W.unreadable.add(B);
    expect(await removeDisposedHelpersOf(A, 'lead')).toBe(1);
  });

  it('runs when an agent.deleted event arrives', async () => {
    W.agents.set(A, [row('h1', { parentAgentId: 'lead', disposedAt: DISPOSED })]);
    const stop = startDisposedHelperCleanup();
    W.listener!({ type: 'agent.created', agentId: 'lead', projectPath: A });
    W.listener!({ type: 'agent.deleted', agentId: 'lead', projectPath: A });
    await vi.waitFor(() => expect(ids(A)).toEqual([]));
    stop();
    expect(W.listener).toBeNull();
  });
});

describe('removeOrphanedDisposedHelpers (#3186)', () => {
  it('removes disposed helpers with no parent or a missing one, through nested helpers, and keeps what it can\'t judge', async () => {
    W.agents.set(A, [
      row('lead'),
      row('kept', { parentAgentId: 'lead', disposedAt: DISPOSED }),
      row('gone1', { parentAgentId: 'missing', disposedAt: DISPOSED }),
      row('released', { disposedAt: DISPOSED }),
      row('plain'),
    ]);
    W.agents.set(B, [
      row('nested', { parentAgentId: 'gone1', parentProjectPath: A, disposedAt: DISPOSED }),
      row('cross-kept', { parentAgentId: 'lead', parentProjectPath: A, disposedAt: DISPOSED }),
      // Its parent's project isn't registered: it might come back, so it stays for Settings.
      row('unregistered', { parentAgentId: 'lead', parentProjectPath: path.join('/work', 'removed'), disposedAt: DISPOSED }),
    ]);
    expect(await removeOrphanedDisposedHelpers()).toEqual({ removed: 3, complete: true });
    expect(ids(A)).toEqual(['lead', 'kept', 'plain']);
    expect(ids(B)).toEqual(['cross-kept', 'unregistered']);
  });

  it('leaves helpers whose parent project can\'t be read, and says it wasn\'t complete', async () => {
    W.agents.set(B, [row('x', { parentAgentId: 'lead', parentProjectPath: A, disposedAt: DISPOSED })]);
    W.unreadable.add(A);
    expect(await removeOrphanedDisposedHelpers()).toEqual({ removed: 0, complete: false });
  });

  it('leaves what a project that was only partly read may still need', async () => {
    // A's missing row could be `lead`, and one of a live helper that names `led` as its orchestrator.
    W.agents.set(A, [row('old', { disposedAt: DISPOSED })]);
    W.agents.set(B, [
      row('x', { parentAgentId: 'lead', parentProjectPath: A, disposedAt: DISPOSED }),
      row('led', { orchestration: { allowed: true } as never, disposedAt: DISPOSED }),
      row('free', { disposedAt: DISPOSED }),
    ]);
    W.partial.add(A);
    expect(await removeOrphanedDisposedHelpers()).toEqual({ removed: 1, complete: false });
    expect(ids(A)).toEqual(['old']);
    expect(ids(B)).toEqual(['x', 'led']);
  });

  it('isn\'t complete when the project list can\'t be read, so the one-time pass runs again', async () => {
    W.agents.set(A, [row('a', { disposedAt: DISPOSED })]);
    W.listFails = true;
    expect(await removeOrphanedDisposedHelpers()).toEqual({ removed: 0, complete: false });
    await removeOrphanedDisposedHelpersOnce();
    expect(fs.existsSync(path.join(W.userData, 'disposed-helpers-cleaned.json'))).toBe(false);
    W.listFails = false;
    await removeOrphanedDisposedHelpersOnce();
    expect(ids(A)).toEqual([]);
    expect(fs.existsSync(path.join(W.userData, 'disposed-helpers-cleaned.json'))).toBe(true);
  });

  it('leaves the rows of a project whose archive can\'t be written, and still does the others', async () => {
    W.agents.set(A, [row('stuck', { disposedAt: DISPOSED })]);
    W.agents.set(B, [row('goes', { disposedAt: DISPOSED })]);
    W.archiveFails.add(A);
    expect(await removeOrphanedDisposedHelpers()).toEqual({ removed: 1, complete: true });
    expect(W.removed).toEqual([[B, 'goes']]);
  });

  it('runs once, and again only while a project couldn\'t be read', async () => {
    W.agents.set(A, [row('a', { disposedAt: DISPOSED })]);
    W.unreadable.add(B);
    await removeOrphanedDisposedHelpersOnce();
    expect(ids(A)).toEqual([]);
    W.agents.set(A, [row('b', { disposedAt: DISPOSED })]);
    W.unreadable.clear();
    await removeOrphanedDisposedHelpersOnce();
    expect(ids(A)).toEqual([]);
    W.agents.set(A, [row('c', { disposedAt: DISPOSED })]);
    await removeOrphanedDisposedHelpersOnce();
    expect(ids(A)).toEqual(['c']);
  });
});

describe('archiveOldDisposedHelpers', () => {
  const NOW = Date.parse(DISPOSED) + 30 * 24 * 60 * 60_000;

  it('archives old ones in every project and in the store of the Dispatcher\'s helpers', async () => {
    fs.mkdirSync(W.dispatcherHelpers);
    W.agents.set(A, [row('lead'), row('h1', { parentAgentId: 'lead', disposedAt: DISPOSED }), row('h2', { parentAgentId: 'lead' })]);
    W.agents.set(B, [row('x1', { parentAgentId: 'lead', parentProjectPath: A, disposedAt: DISPOSED }), row('new', { disposedAt: new Date(NOW - 1000).toISOString() })]);
    W.agents.set(W.dispatcherHelpers, [row('c1', { parentAgentId: 'dispatcher', disposedAt: DISPOSED })]);
    expect(await archiveOldDisposedHelpers(NOW)).toBe(3);
    expect([ids(A), ids(B), ids(W.dispatcherHelpers)]).toEqual([['lead', 'h2'], ['new'], []]);
  });

  it('does nothing when the project list can\'t be read, and keeps going when one archive can\'t be written', async () => {
    W.agents.set(A, [row('a', { disposedAt: DISPOSED })]);
    W.agents.set(B, [row('b', { disposedAt: DISPOSED })]);
    W.listFails = true;
    expect(await archiveOldDisposedHelpers(NOW)).toBe(0);
    W.listFails = false;
    W.archiveFails.add(A);
    expect(await archiveOldDisposedHelpers(NOW)).toBe(1);
    expect([ids(A), ids(B)]).toEqual([['a'], []]);
  });

  it('runs two minutes after a start and then once a day, until it is stopped', async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const add = () => { W.agents.set(A, [row('a', { disposedAt: DISPOSED })]); };
      add();
      const stop = startDisposedHelperCleanup();
      await vi.advanceTimersByTimeAsync(119_000);
      expect(ids(A)).toEqual(['a']);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(ids(A)).toEqual([]));
      add();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      await vi.waitFor(() => expect(ids(A)).toEqual([]));
      stop();
      add();
      await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60_000);
      expect(ids(A)).toEqual(['a']);
    } finally { vi.useRealTimers(); }
  });
});

describe('retainDisposedHelperChats', () => {
  const LATER = '2026-11-05T00:00:00Z';

  it('is given every archived helper and when it was deleted, but none that any project lists again', async () => {
    W.archives.set(A, [row('h1', { disposedAt: DISPOSED }), row('back', { disposedAt: DISPOSED }), row('twice', { disposedAt: LATER }), row('twice', { disposedAt: DISPOSED })]);
    W.agents.set(B, [row('back'), row('lead')]);
    await retainDisposedHelperChats();
    expect(W.retained).toEqual([{ h1: Date.parse(DISPOSED), twice: Date.parse(LATER) }]);
  });

  it.each([
    ['the project list can\'t be read', () => { W.listFails = true; }, { unreadable: ['the project list'] }],
    ['a project can\'t be read', () => { W.unreadable.add(A); }, { unreadable: [A] }],
    ['a project is read from its backup', () => { W.partial.add(A); }, { unreadable: [A] }],
    ['an archive is damaged', () => { W.damaged.add(A); }, { projectPath: A }],
  ])('does nothing at all while %s, and logs which: it may hold the agent, not deleted there', async (_why, change, which) => {
    W.archives.set(B, [row('b', { disposedAt: DISPOSED })]);
    change();
    await retainDisposedHelperChats();
    expect(W.retained).toEqual([]);
    expect(vi.mocked(appLog).mock.lastCall?.[3]).toEqual({ meta: expect.objectContaining(which) });
  });

  it('stops when an archive can\'t be read', async () => {
    W.archives.set(A, [row('a', { disposedAt: DISPOSED })]);
    W.archives.set(B, new Error('EACCES'));
    await expect(retainDisposedHelperChats()).rejects.toThrow('EACCES');
    expect(W.retained).toEqual([]);
  });

  it('says anew whether a helper is still unlisted, and no when that can\'t be told', async () => {
    W.archives.set(A, [row('h1', { disposedAt: DISPOSED })]);
    await retainDisposedHelperChats();
    expect(await W.isUnlisted!('h1')).toBe(true);
    W.agents.set(B, [row('h1')]);
    expect(await W.isUnlisted!('h1')).toBe(false);
    W.agents.set(B, []);
    W.unreadable.add(B);
    expect(await W.isUnlisted!('h1')).toBe(false);
  });
});
