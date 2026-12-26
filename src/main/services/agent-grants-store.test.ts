import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { AgentGrantChanges, GrantChangeHistoryEntry } from '../../shared/agent-grant-changes';
import { GRANT_REQUEST_REASON_MAX } from '../../shared/grant-requests';

const env = vi.hoisted(() => ({
  userDataDir: '',
  notifyToolGateChange: vi.fn(),
  markRosterChanged: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => env.userDataDir,
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn(),
  },
}));

vi.mock('./clubhouse-mcp/orchestration-gate', () => ({
  notifyToolGateChange: (agentId: string) => env.notifyToolGateChange(agentId),
}));

vi.mock('./group-change-signal', () => ({
  markRosterChanged: (projectId: string | null) => env.markRosterChanged(projectId),
}));

import { resetAllSettingsStoresForTests } from './settings-store';
import { withSettingsSurface, type SettingsAuditSurface } from './settings-audit';
import {
  DISPLAY_GRANT_LAYER_LIMIT,
  GRANT_HISTORY_LIMIT,
  getAgentGrantChanges,
  getAgentGrantHistory,
  getAgentGrantRevision,
  grantChangesAllByPerson,
  isPersonSettingsSurface,
  listAgentsWithGrantChanges,
  readAgentGrantChangesForDisplay,
  updateAgentGrantChanges,
} from './agent-grants-store';

let agentCounter = 0;
function nextAgent(prefix = 'agent'): string {
  return `${prefix}_${++agentCounter}`;
}

function grantsFilePath(): string {
  return path.join(env.userDataDir, 'agent-grants.json');
}

function writeRawGrantsFile(content: string | Record<string, unknown>): void {
  const body = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  fs.writeFileSync(grantsFilePath(), body, 'utf-8');
  resetAllSettingsStoresForTests();
}

function makeHistoryEntry(overrides: Partial<GrantChangeHistoryEntry> = {}): GrantChangeHistoryEntry {
  return {
    id: 'hist_1',
    at: '2026-12-01T00:00:00.000Z',
    action: 'agent.read',
    target: { kind: 'self' },
    beforeMode: 'off',
    afterMode: 'allow',
    by: 'user',
    ...overrides,
  };
}

beforeEach(() => {
  env.userDataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-grants-store-')));
  resetAllSettingsStoresForTests();
  env.notifyToolGateChange.mockReset();
  env.markRosterChanged.mockReset();
});

afterEach(() => {
  resetAllSettingsStoresForTests();
  if (env.userDataDir) {
    removeTestTempDirSync(env.userDataDir);
    env.userDataDir = '';
  }
  vi.restoreAllMocks();
});

describe('agent-grants-store persistence, normalization, and prototype safety', () => {
  it('returns defaults for missing files and refuses prototype property lookup for both agents and history', () => {
    expect(getAgentGrantChanges('missing')).toBeUndefined();
    expect(getAgentGrantChanges('toString')).toBeUndefined();
    expect(getAgentGrantChanges('__proto__')).toBeUndefined();
    expect(getAgentGrantRevision('missing')).toBe('legacy');
    expect(getAgentGrantHistory('missing')).toEqual([]);
    expect(getAgentGrantHistory('constructor')).toEqual([]);
    expect(listAgentsWithGrantChanges()).toEqual([]);

    // Seed explicit agents and history objects and verify inherited prototype properties are rejected by own-key checks
    writeRawGrantsFile({ agents: {}, history: {} });
    const inheritedGrantKey = '__clubhouse_test_inherited_grant__';
    const inheritedHistKey = '__clubhouse_test_inherited_history__';
    Object.defineProperty(Object.prototype, inheritedGrantKey, {
      value: { changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'allow' }] },
      configurable: true,
    });
    Object.defineProperty(Object.prototype, inheritedHistKey, {
      value: [makeHistoryEntry({ id: 'inherited_hist' })],
      configurable: true,
    });
    try {
      expect(getAgentGrantChanges(inheritedGrantKey)).toBeUndefined();
      expect(getAgentGrantHistory(inheritedHistKey)).toEqual([]);
    } finally {
      delete (Object.prototype as Record<string, unknown>)[inheritedGrantKey];
      delete (Object.prototype as Record<string, unknown>)[inheritedHistKey];
    }
  });

  it('persists normalized grant changes atomically, notifies gates/roster, and preserves revision after clear', async () => {
    const id = nextAgent('persist');
    let witnessedRev = '';
    const saved = await withSettingsSurface('ui', undefined, () =>
      updateAgentGrantChanges(
        id,
        (current, rev, hist) => {
          expect(current).toBeUndefined();
          expect(rev).toBe('legacy');
          expect(hist).toEqual([]);
          return {
            changes: [
              { action: 'agent.read', target: { kind: 'self' }, mode: 'allow', by: 'user' },
              // Malformed entry should be dropped, never widened
              { action: 'bogus.action' as never, target: { kind: 'any' }, mode: 'allow' },
            ],
          };
        },
        undefined,
        (rev) => { witnessedRev = rev; },
      ),
    );

    expect(saved).toEqual({
      changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'allow', by: 'user' }],
    });
    expect(witnessedRev).toBeTruthy();
    expect(witnessedRev).not.toBe('legacy');
    expect(getAgentGrantRevision(id)).toBe(witnessedRev);
    expect(listAgentsWithGrantChanges()).toEqual([id]);
    expect(env.notifyToolGateChange).toHaveBeenCalledWith(id);
    expect(env.markRosterChanged).toHaveBeenCalledWith(null);

    // Reload from disk (fresh cache) to verify atomic persistence
    resetAllSettingsStoresForTests();
    expect(getAgentGrantChanges(id)).toEqual(saved);
    expect(getAgentGrantRevision(id)).toBe(witnessedRev);

    // Updating a second agent preserves the first agent's grants, and re-updating passes normalized current
    const otherId = nextAgent('other_persist');
    await updateAgentGrantChanges(otherId, () => ({
      changes: [{ action: 'agent.message', target: { kind: 'self' }, mode: 'ask' }],
    }));
    expect(getAgentGrantChanges(id)).toEqual(saved);
    expect(listAgentsWithGrantChanges()).toEqual([id, otherId]);

    // Clearing removes only this agent from agents map, passing its current grants and preserving revision
    const cleared = await updateAgentGrantChanges(id, (cur) => {
      expect(cur).toEqual(saved);
      return undefined;
    });
    expect(cleared).toBeUndefined();
    expect(getAgentGrantChanges(id)).toBeUndefined();
    expect(listAgentsWithGrantChanges()).toEqual([otherId]);
    const revAfterClear = getAgentGrantRevision(id);
    expect(revAfterClear).not.toBe('legacy');
    expect(revAfterClear).not.toBe(witnessedRev);
  });

  it('recovers cleanly from corrupt JSON on disk with exact backup bytes and handles non-object agents/history fields', () => {
    const corruptRaw = '{ not valid json\n';
    writeRawGrantsFile(corruptRaw);
    expect(getAgentGrantChanges('any')).toBeUndefined();
    expect(listAgentsWithGrantChanges()).toEqual([]);
    // Recovery copy is created beside corrupt file with exact original bytes
    const backupPath = `${grantsFilePath()}.unreadable`;
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.readFileSync(backupPath, 'utf-8')).toBe(corruptRaw);

    writeRawGrantsFile({ agents: 'corrupted' as unknown as Record<string, unknown>, history: 'bad' });
    expect(getAgentGrantChanges('any')).toBeUndefined();
    expect(getAgentGrantHistory('any')).toEqual([]);
    expect(listAgentsWithGrantChanges()).toEqual([]);

    writeRawGrantsFile({ agents: null as unknown as Record<string, unknown>, history: null as unknown as Record<string, unknown> });
    expect(getAgentGrantChanges('any')).toBeUndefined();
    expect(getAgentGrantHistory('any')).toEqual([]);
    expect(listAgentsWithGrantChanges()).toEqual([]);

    writeRawGrantsFile({ agents: {}, history: { non_arr: 'not-an-array', non_iter: { bad: 1 } } });
    expect(getAgentGrantHistory('non_arr')).toEqual([]);
    expect(getAgentGrantHistory('non_iter')).toEqual([]);
  });

  it('aborts cleanly on late staged precondition failure without mutating cache/disk/revision trail or notifying, and allows subsequent human update', async () => {
    const id = nextAgent('precond');
    const initial: AgentGrantChanges = {
      changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'ask', by: 'user' }],
    };
    await withSettingsSurface('ui', undefined, () =>
      updateAgentGrantChanges(id, () => initial),
    );
    const initialRev = getAgentGrantRevision(id);
    const diskBefore = fs.readFileSync(grantsFilePath(), 'utf-8');
    env.notifyToolGateChange.mockClear();
    env.markRosterChanged.mockClear();

    // Late abort: initial check() passes, staging file writes and invokes staged(), then rename-time check() throws
    let stagedRan = false;
    await expect(
      withSettingsSurface('ui', undefined, () =>
        updateAgentGrantChanges(
          id,
          () => ({ changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'allow' }] }),
          {
            prepare: async () => undefined,
            staged: () => { stagedRan = true; },
            check: () => {
              if (stagedRan) throw new Error('late staged abort');
            },
          },
        ),
      ),
    ).rejects.toThrow('late staged abort');

    expect(stagedRan).toBe(true);
    expect(getAgentGrantChanges(id)).toEqual(initial);
    expect(getAgentGrantRevision(id)).toBe(initialRev);
    expect(fs.readFileSync(grantsFilePath(), 'utf-8')).toBe(diskBefore);
    expect(env.notifyToolGateChange).not.toHaveBeenCalled();
    expect(env.markRosterChanged).not.toHaveBeenCalled();

    // A subsequent human update starts from the original revision and preserves person-only trail provenance
    let seenRev = '';
    const updated: AgentGrantChanges = {
      changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'allow', by: 'user' }],
    };
    await withSettingsSurface('ui', undefined, () =>
      updateAgentGrantChanges(id, (_cur, rev) => {
        seenRev = rev;
        return updated;
      }),
    );
    expect(seenRev).toBe(initialRev);
    expect(getAgentGrantChanges(id)).toEqual(updated);
    expect(grantChangesAllByPerson(id, initialRev)).toBe(true);
  });
});

describe('agent-grants-store history normalization, bounds, and atomic updates', () => {
  it('filters malformed history entries, clamps reason/optional fields, and enforces GRANT_HISTORY_LIMIT', () => {
    const id = nextAgent('hist');
    const entries: unknown[] = [
      null,
      'not-an-object',
      [],
      { ...makeHistoryEntry(), id: '' },
      { ...makeHistoryEntry(), id: 'x'.repeat(129) },
      { ...makeHistoryEntry(), at: '' },
      { ...makeHistoryEntry(), at: 't'.repeat(41) },
      { ...makeHistoryEntry(), beforeMode: 'invalid' },
      { ...makeHistoryEntry(), afterMode: 'invalid' },
      { ...makeHistoryEntry(), by: 'robot' },
      { ...makeHistoryEntry(), action: 'unknown.action' },
      { ...makeHistoryEntry(), beforeOwnChange: { action: 'unknown.action', target: { kind: 'self' }, mode: 'allow' } },
      // Valid with boundary lengths and optional fields
      makeHistoryEntry({
        id: 'i'.repeat(128),
        at: 'a'.repeat(40),
        by: 'undo',
        beforeOwnChange: { action: 'agent.read', target: { kind: 'self' }, mode: 'ask', by: 'user' },
        reason: `  ${'r'.repeat(GRANT_REQUEST_REASON_MAX + 50)}  `,
        undoneAt: 'u'.repeat(40),
        undoneByEntryId: 'b'.repeat(128),
      }),
      // Valid entry whose optional fields exceed bounds / are blank -> fields omitted, entry kept
      makeHistoryEntry({
        id: 'keep_trimmed_optionals',
        reason: '   ',
        undoneAt: 'u'.repeat(41),
        undoneByEntryId: 'b'.repeat(129),
      }),
    ];

    writeRawGrantsFile({ agents: {}, history: { [id]: entries } });
    const normalized = getAgentGrantHistory(id);
    expect(normalized).toHaveLength(2);
    expect(normalized[0]).toMatchObject({
      id: 'i'.repeat(128),
      at: 'a'.repeat(40),
      by: 'undo',
      beforeOwnChange: { action: 'agent.read', target: { kind: 'self' }, mode: 'ask', by: 'user' },
      reason: 'r'.repeat(GRANT_REQUEST_REASON_MAX),
      undoneAt: 'u'.repeat(40),
      undoneByEntryId: 'b'.repeat(128),
    });
    expect(normalized[1].id).toBe('keep_trimmed_optionals');
    expect(normalized[1].reason).toBeUndefined();
    expect(normalized[1].undoneAt).toBeUndefined();
    expect(normalized[1].undoneByEntryId).toBeUndefined();

    // Bounded to newest 50 (GRANT_HISTORY_LIMIT) entries
    expect(GRANT_HISTORY_LIMIT).toBe(50);
    const overflow = Array.from({ length: 55 }, (_, idx) => makeHistoryEntry({ id: `h_${idx}` }));
    writeRawGrantsFile({ agents: {}, history: { [id]: overflow } });
    const bounded = getAgentGrantHistory(id);
    expect(bounded).toHaveLength(50);
    expect(bounded[0].id).toBe('h_5');
    expect(bounded[bounded.length - 1].id).toBe('h_54');
  });

  it('updates history atomically, rejects array-shaped entries, preserves other agents history, and cleans up empty history records', async () => {
    const id = nextAgent('hist_atomic');
    const sibling = nextAgent('hist_sibling');
    const e1 = makeHistoryEntry({ id: 'e1' });
    const e2 = makeHistoryEntry({ id: 'e2' });
    const arrayDisguised = Object.assign([], makeHistoryEntry({ id: 'array_entry' })) as unknown as GrantChangeHistoryEntry;

    await updateAgentGrantChanges(
      id,
      () => ({ changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'allow' }] }),
      undefined,
      undefined,
      { updateHistory: (cur) => [...cur, e1, arrayDisguised] },
    );
    expect(getAgentGrantHistory(id)).toEqual([e1]);

    // Updating another agent's history must preserve the first agent's history
    await updateAgentGrantChanges(
      sibling,
      () => ({ changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'ask' }] }),
      undefined,
      undefined,
      { updateHistory: () => [e2] },
    );
    expect(getAgentGrantHistory(id)).toEqual([e1]);
    expect(getAgentGrantHistory(sibling)).toEqual([e2]);

    // Update without updateHistory preserves existing history
    await updateAgentGrantChanges(
      id,
      (_cur, _rev, hist) => {
        expect(hist).toEqual([e1]);
        return { changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'ask' }] };
      },
    );
    expect(getAgentGrantHistory(id)).toEqual([e1]);

    // Clearing all agents' history removes the empty history object from disk
    await updateAgentGrantChanges(id, () => undefined, undefined, undefined, { updateHistory: () => [] });
    expect(getAgentGrantHistory(id)).toEqual([]);
    expect(getAgentGrantHistory(sibling)).toEqual([e2]);
    await updateAgentGrantChanges(sibling, () => undefined, undefined, undefined, { updateHistory: () => [] });
    const rawOnDisk = JSON.parse(fs.readFileSync(grantsFilePath(), 'utf-8')) as Record<string, unknown>;
    expect(rawOnDisk.history).toBeUndefined();
  });
});

describe('person surfaces and revision trail provenance', () => {
  it.each<[SettingsAuditSurface, boolean]>([
    ['ui', true],
    ['annex_desktop', true],
    ['mobile', true],
    ['system', false],
    ['mcp', false],
    ['dispatcher', false],
    ['persona', false],
    ['cli', false],
  ])('classifies settings surface %s as person=%s', (surface, expected) => {
    expect(withSettingsSurface(surface, undefined, () => isPersonSettingsSurface())).toBe(expected);
  });

  it('tracks person-only chains up to 16 steps and rejects non-person, bySelf, or truncated chains', async () => {
    const id = nextAgent('trail');
    const startRev = getAgentGrantRevision(id);
    expect(grantChangesAllByPerson(id, startRev)).toBe(true);
    expect(grantChangesAllByPerson(id, 'unknown_rev')).toBe(false);

    // 16 consecutive human edits remain verifiable from startRev
    for (let i = 0; i < 16; i++) {
      await withSettingsSurface(i % 3 === 0 ? 'ui' : i % 3 === 1 ? 'mobile' : 'annex_desktop', undefined, () =>
        updateAgentGrantChanges(id, () => ({ changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: i % 2 === 0 ? 'allow' : 'ask' }] })),
      );
    }
    expect(grantChangesAllByPerson(id, startRev)).toBe(true);

    // 17th human edit evicts the oldest trail link -> startRev is no longer reachable
    const revAfterFirst = getAgentGrantRevision(id);
    await withSettingsSurface('ui', undefined, () =>
      updateAgentGrantChanges(id, () => ({ changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'off' }] })),
    );
    expect(grantChangesAllByPerson(id, startRev)).toBe(false);
    expect(grantChangesAllByPerson(id, revAfterFirst)).toBe(true);

    // bySelf: true marks person: false even when invoked on ui surface
    const beforeSelf = getAgentGrantRevision(id);
    await withSettingsSurface('ui', undefined, () =>
      updateAgentGrantChanges(id, () => ({ changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'allow' }] }), undefined, undefined, { bySelf: true }),
    );
    expect(grantChangesAllByPerson(id, beforeSelf)).toBe(false);

    // Non-person surface (mcp) marks person: false
    const beforeMcp = getAgentGrantRevision(id);
    await withSettingsSurface('mcp', id, () =>
      updateAgentGrantChanges(id, () => ({ changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'ask' }] })),
    );
    expect(grantChangesAllByPerson(id, beforeMcp)).toBe(false);
  });
});

describe('readAgentGrantChangesForDisplay strict validation and provenance', () => {
  it('rejects empty and over-2048 agentIds, accepts 2048-char id, and reports missing/unreadable files', () => {
    expect(readAgentGrantChangesForDisplay('')).toMatchObject({ state: 'unavailable', reason: 'invalid' });
    expect(readAgentGrantChangesForDisplay('a'.repeat(2049))).toMatchObject({ state: 'unavailable', reason: 'invalid' });
    expect(readAgentGrantChangesForDisplay('a'.repeat(2048))).toMatchObject({ state: 'ok', value: undefined });

    const missing = readAgentGrantChangesForDisplay('unknown_agent');
    expect(missing).toMatchObject({ state: 'ok', value: undefined });
    expect(missing.inputs[0].source).toBe('primary');

    writeRawGrantsFile('{ broken json');
    const unreadable = readAgentGrantChangesForDisplay('a1');
    expect(unreadable).toMatchObject({ state: 'unavailable', reason: 'unreadable' });
  });

  it('rejects malformed structure, prototype bypass, bad by/connected flags, and layer/entry size limits', () => {
    const id = nextAgent('disp');
    writeRawGrantsFile({ agents: [] });
    expect(readAgentGrantChangesForDisplay(id)).toMatchObject({ state: 'unavailable', reason: 'invalid' });

    writeRawGrantsFile({ agents: {} });
    expect(readAgentGrantChangesForDisplay('toString')).toMatchObject({ state: 'ok', value: undefined });

    const invalidRecords: unknown[] = [
      null,
      'str',
      {}, // neither changes nor template
      { changes: 'not-array' },
      { changes: '' },
      { template: 'not-array' },
      { template: '' },
      { changes: [null] },
      { changes: [{ action: 'agent.read', target: 'not-object', mode: 'allow' }] },
      { changes: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'allow', by: 'undo' }] },
      { changes: [{ action: 'agent.read', target: { kind: 'connected', onlyDispatcher: 'yes' }, mode: 'allow' }] },
      { changes: [{ action: 'agent.read', target: { kind: 'connected', onlyDispatcher: true, wakeOn: true }, mode: 'allow' }] },
      { changes: [{ action: 'agent.read', target: { kind: 'connected', excludeDispatcher: true, wakeOn: true }, mode: 'allow' }] },
      { changes: [{ action: 'bogus.action', target: { kind: 'self' }, mode: 'allow' }] },
      { template: [{ action: 'agent.read', target: { kind: 'self' }, mode: 'bogus' }] },
    ];
    for (const record of invalidRecords) {
      writeRawGrantsFile({ agents: { [id]: record } });
      expect(readAgentGrantChangesForDisplay(id), JSON.stringify(record)).toMatchObject({ state: 'unavailable', reason: 'invalid' });
    }

    // Layer length boundary: 100 (DISPLAY_GRANT_LAYER_LIMIT) ok, 101 limit
    expect(DISPLAY_GRANT_LAYER_LIMIT).toBe(100);
    const exact100 = Array.from({ length: 100 }, () => ({ action: 'agent.read', target: { kind: 'self' }, mode: 'allow' }));
    writeRawGrantsFile({ agents: { [id]: { changes: exact100 } } });
    expect(readAgentGrantChangesForDisplay(id)).toMatchObject({ state: 'ok' });

    const over100 = [...exact100, { action: 'agent.read', target: { kind: 'self' }, mode: 'allow' }];
    writeRawGrantsFile({ agents: { [id]: { changes: over100 } } });
    expect(readAgentGrantChangesForDisplay(id)).toMatchObject({ state: 'unavailable', reason: 'limit' });

    // Single entry UTF-8 byte boundary: 4096 bytes ok (ASCII & multi-byte), 4097 UTF-8 bytes with 4096 UTF-16 code units -> limit
    const baseEntry = { action: 'agent.read', target: { kind: 'project', project: { path: '' } }, mode: 'allow' };
    const padBytes = 4096 - Buffer.byteLength(JSON.stringify(baseEntry));
    const exact4096Ascii = { action: 'agent.read', target: { kind: 'project', project: { path: 'p'.repeat(padBytes) } }, mode: 'allow' };
    expect(Buffer.byteLength(JSON.stringify(exact4096Ascii))).toBe(4096);
    writeRawGrantsFile({ agents: { [id]: { changes: [exact4096Ascii] } } });
    expect(readAgentGrantChangesForDisplay(id)).toMatchObject({ state: 'ok' });

    // Multi-byte 'é' (1 UTF-16 code unit, 2 UTF-8 bytes): 4095 chars = 4096 bytes -> ok; 4096 chars = 4097 bytes -> limit
    const exact4096Utf8 = { action: 'agent.read', target: { kind: 'project', project: { path: `${'p'.repeat(padBytes - 2)}é` } }, mode: 'allow' };
    expect(JSON.stringify(exact4096Utf8).length).toBe(4095);
    expect(Buffer.byteLength(JSON.stringify(exact4096Utf8))).toBe(4096);
    writeRawGrantsFile({ agents: { [id]: { changes: [exact4096Utf8] } } });
    expect(readAgentGrantChangesForDisplay(id)).toMatchObject({ state: 'ok' });

    const over4096Utf8 = { action: 'agent.read', target: { kind: 'project', project: { path: `${'p'.repeat(padBytes - 1)}é` } }, mode: 'allow' };
    expect(JSON.stringify(over4096Utf8).length).toBe(4096);
    expect(Buffer.byteLength(JSON.stringify(over4096Utf8))).toBe(4097);
    writeRawGrantsFile({ agents: { [id]: { changes: [over4096Utf8] } } });
    expect(readAgentGrantChangesForDisplay(id)).toMatchObject({ state: 'unavailable', reason: 'limit' });
  });

  it('reads valid changes and template layers from primary disk and host-cache after load', async () => {
    const id = nextAgent('disp_ok');
    const valid: AgentGrantChanges = {
      changes: [
        { action: 'agent.message', target: { kind: 'connected', onlyDispatcher: true }, mode: 'allow', by: 'dispatcher' },
        { action: 'agent.read', target: { kind: 'self' }, mode: 'ask', by: 'self' },
      ],
      template: [
        { action: 'agent.read', target: { kind: 'connected', wakeOn: true }, mode: 'allow' },
      ],
    };
    writeRawGrantsFile({ agents: { [id]: valid } });

    const fromPrimary = readAgentGrantChangesForDisplay(id);
    expect(fromPrimary).toMatchObject({ state: 'ok', value: valid });
    expect(fromPrimary.inputs[0].source).toBe('primary');

    // Warm store cache via getAgentGrantChanges -> subsequent display read uses host-cache
    expect(getAgentGrantChanges(id)).toEqual(valid);
    const fromCache = readAgentGrantChangesForDisplay(id);
    expect(fromCache).toMatchObject({ state: 'ok', value: valid });
    expect(fromCache.inputs[0].source).toBe('host-cache');
  });
});
