import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  base: '',
  bindings: [] as Array<{ agentId: string; targetId: string; targetKind: string; disabledTools?: string[]; enabledTools?: string[] }>,
}));
vi.mock('electron', () => ({ app: { getPath: () => state.base } }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({
  bindingManager: {
    getBindingsForAgent: (agentId: string) => state.bindings.filter((b) => b.agentId === agentId),
  },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import {
  connectionAuthority, connectionDirectionActive, connectionMigrationDone, deniedConnectionTools,
  putConnectionDirection, fillConnectionTools, getConnectionDirection, linkCardDirections, linkConnectionDirections,
  listConnectionDirectionsForInspection, localConnectionWakeOn, markNetworkDirectionRemovedByUser,
  removeAgentNetworkSources, removeCardDirection, removeConnectionDirection, clearUserRemovedAgentNetworkSources,
  onConnectionGrantsChanged, reenableConnectionDirection, reenableRemoteConnection, rollBackConnectionDirections,
  runConnectionMigration, setConnectionDirections, setConnectionTools, setConnectionLink, updateAgentNetworkLinks,
  withActivity, _setConnectionGrantsVersionForTesting, _forgetConnectionMigrationForTesting,
  listAllConnectionDirections, listConnectionDirections, listLinkedDirections, removeConnectionDirections,
} from './connection-grants-store';
import * as shared from '../../shared/connection-grants';
import { resetAllSettingsStoresForTests, setSettingsStoreAuditor } from './settings-store';
import { appLog } from './log-service';
import { configurePairingBindings, PairingNotCurrentError, retireEndedPairings, _resetPairingBindingsForTesting } from './pairing-bindings';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { startFederation } from './dispatcher-federation-policy';
import { withSettingsSurface } from './settings-audit';
import type { AnnexPeer } from '../../shared/types';

const A = { agentId: 'a' };
const B = { agentId: 'b' };
const Z = { agentId: 'z' };
const grantsPath = () => path.join(state.base, 'connection-grants.json');
const readGrants = () => JSON.parse(fs.readFileSync(grantsPath(), 'utf-8')) as { directions: unknown[] };

beforeEach(() => {
  state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-grants-store-'));
  state.bindings = [];
  resetAllSettingsStoresForTests();
  _resetPairingBindingsForTesting();
});

afterEach(() => {
  setSettingsStoreAuditor(null);
  _resetPairingBindingsForTesting();
  vi.restoreAllMocks();
  removeTestTempDirSync(state.base);
});

describe('agent network source removal (#3659)', () => {
  const owner = { agentId: 'a', machineId: Array(16).fill('aa').join(':') };
  const remote = { agentId: 'remote', machineId: Array(16).fill('bb').join(':') };
  const pairs = [{ from: A, to: remote }];

  it('guards user-owned switches even when a remove supplies tool changes', async () => {
    await updateAgentNetworkLinks(pairs, owner, 'add', [['send_file']]);
    await setConnectionLink(A, remote, true);
    const saved = getConnectionDirection(A, remote)!;
    await expect(updateAgentNetworkLinks(pairs, owner, 'remove', [[]])).rejects.toThrow('owns these switches');
    expect(getConnectionDirection(A, remote)).toEqual(saved);
    await updateAgentNetworkLinks(pairs, owner, 'remove');
    const remaining = getConnectionDirection(A, remote)!;
    expect(remaining.link).toEqual(saved.link);
    expect(remaining.disabledTools).toEqual(saved.disabledTools);
    expect(remaining.disabledTools).toContain('send_file');
    expect(remaining.agentLinks?.[0].removedAt).toEqual(expect.any(String));
  });

  it('never changes saved switches on removal even if the caller owns them', async () => {
    await updateAgentNetworkLinks(pairs, owner, 'add', [['send_file']]);
    await updateAgentNetworkLinks(pairs, owner, 'remove', [[]]);
    expect(getConnectionDirection(A, remote)).toMatchObject({
      disabledTools: ['send_file'], agentLinks: [{ ...owner, removedAt: expect.any(String) }],
    });
  });

  it('keeps other agents sources and switches when removing only the caller source', async () => {
    const other = { agentId: 'other', machineId: owner.machineId };
    await updateAgentNetworkLinks(pairs, owner, 'add', [['send_file']]);
    await updateAgentNetworkLinks(pairs, other, 'add');
    await expect(updateAgentNetworkLinks(pairs, owner, 'remove', [[]])).rejects.toThrow('owns these switches');
    await updateAgentNetworkLinks(pairs, owner, 'remove');
    expect(getConnectionDirection(A, remote)).toMatchObject({
      disabledTools: ['send_file'], agentLinks: [{ ...owner, removedAt: expect.any(String) }, other],
    });
    expect(getConnectionDirection(A, remote)?.agentLinks?.[1].removedAt).toBeUndefined();
  });
});

describe('atomic explicit user links', () => {
  it('deduplicates directions, including accepted self-directions, in one durable mutation', async () => {
    const changed = vi.fn();
    const unsubscribe = onConnectionGrantsChanged(changed);
    const rename = vi.spyOn(fs.promises, 'rename');
    try {
      const written = await linkConnectionDirections([
        { from: A, to: B }, { from: B, to: A }, { from: A, to: B }, { from: A, to: A }, { from: A, to: A },
      ]);
      expect(written).toHaveLength(3);
      expect(readGrants().directions).toHaveLength(3);
      expect(rename.mock.calls.filter(([, to]) => String(to) === grantsPath())).toHaveLength(1);
      expect(changed.mock.calls).toEqual([[A, B], [B, A], [A, A]]);
    } finally {
      unsubscribe();
    }
  });

  it('rejects an invalid address before writing any valid direction from the same request', async () => {
    const rename = vi.spyOn(fs.promises, 'rename');
    await expect(linkConnectionDirections([{ from: A, to: B }, { from: { agentId: '' }, to: A }])).rejects.toThrow('address');
    expect(getConnectionDirection(A, B)).toBeUndefined();
    expect(rename).not.toHaveBeenCalled();
  });

  it('reports a failing listener without exposing its error or skipping the remaining listeners', async () => {
    const unsubscribeFailing = onConnectionGrantsChanged(() => { throw new Error('private listener details'); });
    const remaining = vi.fn();
    const unsubscribeRemaining = onConnectionGrantsChanged(remaining);
    try {
      await linkConnectionDirections([{ from: A, to: B }]);
      expect(getConnectionDirection(A, B)?.link).toBeDefined();
      expect(remaining).toHaveBeenCalledWith(A, B);
      expect(appLog).toHaveBeenCalledExactlyOnceWith('core:mcp', 'warn', 'Could not notify a connection-permissions listener after saving grants');
    } finally {
      unsubscribeFailing();
      unsubscribeRemaining();
    }
  });

  it('preserves linked and unrelated raw records instead of normalizing or repairing the store', async () => {
    const linked = {
      from: A, to: B, disabledTools: ['send_file'], enabledTools: ['future_enabled'],
      link: { createdAt: '2025-01-01T00:00:00.000Z' }, updatedAt: '2025-02-01T00:00:00.000Z', futureField: 'retained',
    };
    const unrelated = { from: Z, to: A, disabledTools: ['future_denied', 'future_denied', 1], futureField: true };
    const malformed = { from: { agentId: '' }, to: B, unknown: 'retain' };
    fs.writeFileSync(grantsPath(), JSON.stringify({ version: 1, directions: [linked, unrelated, malformed], migrations: ['saved'] }));
    await linkConnectionDirections([{ from: A, to: B }, { from: B, to: A }]);
    expect(readGrants()).toEqual({
      version: 1, directions: [linked, unrelated, malformed, expect.objectContaining({
        from: B, to: A, disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'], link: expect.anything(),
      })], migrations: ['saved'],
    });
  });

  it('reads saved switches and concurrent edits under the standard update lock', async () => {
    await Promise.all([
      setConnectionTools(A, B, ['send_file', 'future_denied'], ['future_enabled']),
      linkConnectionDirections([{ from: A, to: B }, { from: B, to: A }]),
      setConnectionTools(Z, B, ['wake_agent'], []),
    ]);
    expect(getConnectionDirection(A, B)).toMatchObject({
      disabledTools: ['send_file', 'future_denied'], enabledTools: ['future_enabled'], link: expect.anything(),
    });
    expect(getConnectionDirection(B, A)?.link).toBeDefined();
    expect(getConnectionDirection(Z, B)).toMatchObject({ disabledTools: ['wake_agent'] });
    expect(readGrants().directions).toHaveLength(3);
  });

  it('checks a newer store version under the lock without replacing it', async () => {
    const versionChange = _setConnectionGrantsVersionForTesting(2);
    const link = linkConnectionDirections([{ from: A, to: B }, { from: B, to: A }]);
    await versionChange;
    await expect(link).rejects.toThrow('newer Clubhouse');
    expect(readGrants()).toEqual({ version: 2, directions: [] });
  });

  it('refuses a malformed directions container without overwriting its bytes', async () => {
    const raw = JSON.stringify({ version: 1, directions: { unknown: 'retain' } });
    fs.writeFileSync(grantsPath(), raw);
    await expect(linkConnectionDirections([{ from: A, to: B }])).rejects.toThrow('not a list');
    expect(fs.readFileSync(grantsPath(), 'utf-8')).toBe(raw);
    expect(listAllConnectionDirections()).toEqual([]);
  });
});


describe('Connections card sources', () => {
  it('writes both selected directions atomically and preserves them when switches change', async () => {
    await linkCardDirections([
      { from: A, to: B, disabledTools: ['clear_agent'], enabledTools: ['wake_agent'] },
      { from: B, to: A, disabledTools: ['compact_agent'], enabledTools: [] },
    ]);
    await setConnectionTools(A, B, ['send_file'], []);
    expect(getConnectionDirection(A, B)).toMatchObject({ cardLink: expect.anything(), disabledTools: ['send_file'] });
    expect(getConnectionDirection(B, A)).toMatchObject({ cardLink: expect.anything(), disabledTools: ['compact_agent'] });
    resetAllSettingsStoresForTests();
    expect(getConnectionDirection(A, B)?.cardLink).toBeDefined();
    await removeCardDirection(A, B);
    expect(getConnectionDirection(A, B)?.cardLink).toBeUndefined();
    expect(getConnectionDirection(B, A)?.cardLink).toBeDefined();
  });

  it('rejects both writes when a direction already has a user link', async () => {
    await linkConnectionDirections([{ from: B, to: A }]);
    await expect(linkCardDirections([
      { from: A, to: B, disabledTools: [], enabledTools: [] },
      { from: B, to: A, disabledTools: [], enabledTools: [] },
    ])).rejects.toThrow('already connected');
    expect(getConnectionDirection(A, B)).toBeUndefined();
    expect(getConnectionDirection(B, A)?.link).toBeDefined();
  });
});


describe('unchanged grant persistence', () => {
  const direction = {
    from: A, to: B, disabledTools: ['send_file'], updatedAt: '2026-01-02T00:00:00.000Z',
  };

  it('does not write, audit, notify or change bytes for repeated or older incoming directions', async () => {
    // Preserve even unknown raw metadata when the normalized direction is unchanged.
    const raw = JSON.stringify({ version: 1, directions: [{ ...direction, future: true }] });
    fs.writeFileSync(grantsPath(), raw);
    const open = vi.spyOn(fs.promises, 'open');
    const rename = vi.spyOn(fs.promises, 'rename');
    const audit = vi.fn();
    setSettingsStoreAuditor(audit);
    const changed = vi.fn();
    const unsubscribe = onConnectionGrantsChanged(changed);
    try {
      expect(await putConnectionDirection(direction)).toBe(false);
      expect(await putConnectionDirection({ ...direction, disabledTools: [], updatedAt: '2026-01-01T00:00:00.000Z' })).toBe(false);
      expect(open).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(fs.readFileSync(grantsPath(), 'utf-8')).toBe(raw);
      expect(fs.readdirSync(state.base)).toEqual(['connection-grants.json']);
    } finally {
      unsubscribe();
    }
  });

  it('persists a newer incoming direction and notifies only after it commits', async () => {
    await putConnectionDirection(direction);
    const rename = vi.spyOn(fs.promises, 'rename');
    const audit = vi.fn();
    setSettingsStoreAuditor(audit);
    const newer = { ...direction, disabledTools: [], updatedAt: '2026-01-03T00:00:00.000Z' };
    const changed = vi.fn(() => expect(readGrants().directions).toEqual([newer]));
    const unsubscribe = onConnectionGrantsChanged(changed);
    try {
      expect(await putConnectionDirection(newer)).toBe(true);
      expect(rename).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(changed).toHaveBeenCalledExactlyOnceWith(A, B);
      resetAllSettingsStoresForTests();
      expect(getConnectionDirection(A, B)).toEqual(newer);
    } finally {
      unsubscribe();
    }
  });

  it('persists source and protection merges even when the incoming timestamp is older', async () => {
    await putConnectionDirection(direction);
    const rename = vi.spyOn(fs.promises, 'rename');
    const incoming = {
      ...direction, updatedAt: '2026-01-01T00:00:00.000Z', agentToolsProtected: true,
      agentLinks: [{ agentId: 'owner', machineId: 'remote', createdAt: '2026-01-01T00:00:00.000Z' }],
    };
    expect(await putConnectionDirection(incoming)).toBe(true);
    expect(await putConnectionDirection(incoming)).toBe(false);
    expect(rename).toHaveBeenCalledTimes(1);
    resetAllSettingsStoresForTests();
    expect(getConnectionDirection(A, B)).toMatchObject({ ...incoming, updatedAt: direction.updatedAt });
  });

  it('rolls back failed real changes so a retry still persists', async () => {
    await putConnectionDirection(direction);
    const newer = { ...direction, disabledTools: [], updatedAt: '2026-01-03T00:00:00.000Z' };
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk failure'));
    const audit = vi.fn();
    setSettingsStoreAuditor(audit);
    const changed = vi.fn();
    const unsubscribe = onConnectionGrantsChanged(changed);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(putConnectionDirection(newer)).rejects.toThrow('disk failure');
      expect(getConnectionDirection(A, B)).toEqual(direction);
      expect(readGrants().directions).toEqual([direction]);
      expect(audit).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(await putConnectionDirection(newer)).toBe(true);
      expect(rename).toHaveBeenCalledTimes(2);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(changed).toHaveBeenCalledTimes(1);
      resetAllSettingsStoresForTests();
      expect(getConnectionDirection(A, B)).toEqual(newer);
    } finally {
      unsubscribe();
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('decides no-ops under the lock while preserving queued real changes', async () => {
    const rename = vi.spyOn(fs.promises, 'rename');
    const newer = { ...direction, updatedAt: '2026-01-03T00:00:00.000Z', disabledTools: ['wake_agent'] };
    expect(await Promise.all([
      putConnectionDirection(newer),
      putConnectionDirection(direction),
      putConnectionDirection(newer),
      fillConnectionTools(A, B, []),
      setConnectionTools(Z, B, ['send_file']),
    ])).toEqual([true, false, false, false, expect.anything()]);
    expect(rename).toHaveBeenCalledTimes(2);
    resetAllSettingsStoresForTests();
    expect(getConnectionDirection(A, B)).toEqual(newer);
    expect(getConnectionDirection(Z, B)?.disabledTools).toEqual(['send_file']);
    expect(readGrants().directions).toHaveLength(2);
  });
});

describe('putConnectionDirection with a commit precondition', () => {
  const direction = { from: A, to: B, disabledTools: ['send_file'], updatedAt: '2026-01-02T00:00:00.000Z' };
  const newer = { ...direction, disabledTools: [], updatedAt: '2026-01-03T00:00:00.000Z' };
  class Refused extends Error {}

  it('checks it once the write holds the store lock, after an earlier queued write', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let refuse = false;
    const blocker = setConnectionLink(Z, B, true, [], { prepare: () => gate, check: () => {} });
    const changed = vi.fn();
    const unsubscribe = onConnectionGrantsChanged(changed);
    try {
      const put = putConnectionDirection(direction, { precondition: { prepare: async () => {}, check: () => { if (refuse) throw new Refused('refused'); } } });
      // Allowed when the write was asked for, refused by the time it reaches the lock.
      refuse = true;
      release();
      await blocker;
      await expect(put).rejects.toBeInstanceOf(Refused);
      expect(getConnectionDirection(A, B)).toBeUndefined();
      expect(changed).toHaveBeenCalledExactlyOnceWith(Z, B);
      resetAllSettingsStoresForTests();
      expect(getConnectionDirection(A, B)).toBeUndefined();
      expect(getConnectionDirection(Z, B)?.link).toBeTruthy();
    } finally {
      unsubscribe();
    }
  });

  it('refused just before saving: the earlier copy stays in memory and on disk, and nothing is announced', async () => {
    await putConnectionDirection(direction);
    let checks = 0;
    const changed = vi.fn();
    const unsubscribe = onConnectionGrantsChanged(changed);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Passes under the lock, refused at the save that follows the merge.
      await expect(putConnectionDirection(newer, { precondition: { prepare: async () => {}, check: () => { if (++checks > 1) throw new Refused('refused'); } } })).rejects.toBeInstanceOf(Refused);
      expect(checks).toBeGreaterThan(1);
      expect(getConnectionDirection(A, B)).toEqual(direction);
      expect(readGrants().directions).toEqual([direction]);
      expect(changed).not.toHaveBeenCalled();
      // The same write without one still merges as before.
      expect(await putConnectionDirection(newer)).toBe(true);
      resetAllSettingsStoresForTests();
      expect(getConnectionDirection(A, B)).toEqual(newer);
    } finally {
      unsubscribe();
      error.mockRestore();
    }
  });

  it('passing: the same merge and answer as without one', async () => {
    const pass = { prepare: async () => {}, check: () => {} };
    expect(await putConnectionDirection(direction, { precondition: pass })).toBe(true);
    expect(await putConnectionDirection(direction, { precondition: pass })).toBe(false);
    expect(await putConnectionDirection({ ...direction, updatedAt: '2026-01-01T00:00:00.000Z' }, { precondition: pass })).toBe(false);
    expect(await putConnectionDirection(newer, { precondition: pass })).toBe(true);
    resetAllSettingsStoresForTests();
    expect(getConnectionDirection(A, B)).toEqual(newer);
  });
});

describe('reading a large store', () => {
  type Direction = shared.ConnectionDirection;
  const save = (directions: unknown[]) => {
    fs.writeFileSync(grantsPath(), JSON.stringify({ version: 1, directions }));
    resetAllSettingsStoresForTests();
  };
  const at = (n: number) => new Date(1_797_000_000_000 + n).toISOString();

  it('answers as a scan of every entry would, malformed and repeated entries included', () => {
    let seed = 7;
    const next = (n: number) => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return (seed >>> 16) % n; };
    // Ids with the separators of a direction key in them must not be taken for one another.
    const ids = ['a', 'b', 'a>/b', 'b>/c', '/a', 'm/a', 'c', '__proto__'];
    const end = () => ({ agentId: ids[next(ids.length)], ...(next(3) === 0 && { machineId: ['m', 'n'][next(2)] }) });
    const directions: unknown[] = Array.from({ length: 300 }, (_, i) => (next(12) === 0
      ? [null, { from: { agentId: '' }, to: end() }, { from: end() }, 'x'][next(4)]
      : { from: end(), to: end(), disabledTools: [`tool-${i}`, `tool-${i}`, 3], updatedAt: at(i), ...(next(4) === 0 && { link: { createdAt: at(i) } }) }));
    // Two directions with one joined key, first and last in the file.
    const joined = [{ from: { agentId: 'a>/b' }, to: { agentId: 'c' } }, { from: { agentId: 'a' }, to: { agentId: 'b>/c' } }];
    expect(shared.directionKey(joined[0].from, joined[0].to)).toBe(shared.directionKey(joined[1].from, joined[1].to));
    directions.unshift({ ...joined[0], disabledTools: ['first'], updatedAt: at(400) });
    directions.push({ ...joined[1], disabledTools: ['last'], updatedAt: at(401) });
    save(directions);
    const scan = directions.map(shared.normalizeConnectionDirection).filter((d): d is Direction => !!d);
    // The list holds what this test is about: every id on both ends, bad entries and repeats.
    for (const side of ['from', 'to'] as const) expect(new Set(scan.map((d) => d[side].agentId))).toEqual(new Set(ids));
    expect(new Set(directions.filter((d) => !shared.normalizeConnectionDirection(d)).map((d) => Object.keys(Object(d)).join())).size).toBe(4);
    expect(new Set(scan.map((d) => JSON.stringify([d.from, d.to]))).size).toBeLessThan(scan.length);
    const same = (a: Direction['from'], b: Direction['from']) => a.agentId === b.agentId && (a.machineId ?? '') === (b.machineId ?? '');

    expect(listAllConnectionDirections()).toEqual(scan);
    expect(listLinkedDirections()).toEqual(scan.filter((d) => !!d.link));
    const ends = [...ids, 'missing'].flatMap((agentId) => [{ agentId }, { agentId, machineId: 'm' }, { agentId, machineId: 'n' }]);
    for (const id of [...ids, 'missing']) expect(listConnectionDirections(id)).toEqual(scan.filter((d) => d.from.agentId === id || d.to.agentId === id));
    for (const from of ends) for (const to of ends) {
      expect(getConnectionDirection(from, to)).toEqual(scan.find((d) => same(d.from, from) && same(d.to, to)));
    }
  });

  it('looks at one entry for one direction, not at all of them', () => {
    save(Array.from({ length: 2_000 }, (_, i) => ({ from: { agentId: `helper-${i}` }, to: { agentId: `owner-${i % 4}` }, disabledTools: [], updatedAt: at(i) })));
    const from = { agentId: 'helper-1201' }, to = { agentId: 'owner-1' };
    expect(getConnectionDirection(from, to)?.updatedAt).toBe(at(1_201));
    const lengths: number[] = [];
    const spies = (['map', 'find', 'filter'] as const).map((name) => {
      const real = Array.prototype[name] as (...args: unknown[]) => unknown;
      return vi.spyOn(Array.prototype, name).mockImplementation(function (this: unknown[], ...args: unknown[]) {
        lengths[lengths.length] = this.length;
        return real.apply(this, args) as never;
      });
    });
    let found: Direction | undefined;
    try { found = getConnectionDirection(from, to); } finally { for (const spy of spies) spy.mockRestore(); }
    expect(found?.updatedAt).toBe(at(1_201));
    expect(lengths.length).toBeGreaterThan(0);
    expect(Math.max(...lengths)).toBeLessThan(500);

    // Also chooses the shorter list when `to` has fewer entries than `from`.
    save(Array.from({ length: 2_000 }, (_, i) => ({ from: { agentId: `owner-${i % 4}` }, to: { agentId: `helper-${i}` }, disabledTools: [], updatedAt: at(i) })));
    const revFrom = { agentId: 'owner-1' }, revTo = { agentId: 'helper-1201' };
    expect(getConnectionDirection(revFrom, revTo)?.updatedAt).toBe(at(1_201));
    const revLengths: number[] = [];
    const revSpies = (['map', 'find', 'filter'] as const).map((name) => {
      const real = Array.prototype[name] as (...args: unknown[]) => unknown;
      return vi.spyOn(Array.prototype, name).mockImplementation(function (this: unknown[], ...args: unknown[]) {
        revLengths[revLengths.length] = this.length;
        return real.apply(this, args) as never;
      });
    });
    try { found = getConnectionDirection(revFrom, revTo); } finally { for (const spy of revSpies) spy.mockRestore(); }
    expect(found?.updatedAt).toBe(at(1_201));
    expect(Math.max(...revLengths)).toBeLessThan(50);
  });

  it('sees committed grants, removals and reloads, and keeps them through a failed save', async () => {
    expect(getConnectionDirection(A, B)).toBeUndefined();
    await setConnectionTools(A, B, ['send_file']);
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['send_file']);
    await setConnectionTools(A, B, ['wake']);
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['wake']);

    // Read while the save that will fail is still being written.
    const during: Array<string[] | undefined> = [];
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
      during.push(getConnectionDirection(A, B)?.disabledTools);
      throw new Error('disk full');
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(setConnectionTools(A, B, ['read_output'])).rejects.toThrow('disk full');
    rename.mockRestore();
    quiet.mockRestore();
    expect(during[0]).toEqual(['wake']);
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['wake']);

    await setConnectionTools(A, Z, []);
    await removeConnectionDirections('b');
    expect(getConnectionDirection(A, B)).toBeUndefined();
    expect(listConnectionDirections('a').map((d) => d.to.agentId)).toEqual(['z']);

    save([{ from: B, to: A, disabledTools: [], updatedAt: at(1) }]);
    expect(listAllConnectionDirections().map((d) => [d.from.agentId, d.to.agentId])).toEqual([['b', 'a']]);
  });

  it('gives each reader its own copy', async () => {
    await setConnectionTools(A, B, ['send_file']);
    const changes: Array<() => Direction> = [
      () => getConnectionDirection(A, B)!, () => listConnectionDirections('a')[0], () => listAllConnectionDirections()[0], () => listAllConnectionDirections(() => true)[0],
    ];
    for (const read of changes) {
      const mine = read();
      mine.disabledTools.length = 0;
      mine.to.agentId = 'changed';
    }
    for (const read of changes) expect(read()).toMatchObject({ from: A, to: B, disabledTools: ['send_file'] });
  });
});

describe('pairing-bound authority, activity, and local UI re-enable', () => {
  const peerFp = 'aa:bb:cc:dd:ee:ff';
  const remoteEnd = { agentId: 'r1', machineId: peerFp };
  const makePeer = (fp = peerFp) => freshSavedPairing({ fingerprint: fp, alias: 'Peer', role: 'member', kind: 'desktop' } as AnnexPeer);

  function setupPairing(initialPeers: AnnexPeer[]) {
    let peers = [...initialPeers];
    configurePairingBindings({
      peer: (fp) => peers.find((p) => p.fingerprint.toLowerCase() === fp.toLowerCase()),
      approved: () => true,
      self: () => 'self-fp',
      file: () => undefined,
    });
    return {
      replace(nextPeers: AnnexPeer[]) {
        retireEndedPairings(peers, nextPeers);
        peers = [...nextPeers];
      },
    };
  }

  it('binds newly created remote directions to the current pairing and degrades authority on retirement', async () => {
    const p1 = makePeer();
    const env = setupPairing([p1]);
    await setConnectionLink(A, remoteEnd, true, ['send_file']);
    expect(connectionDirectionActive({ from: A, to: B })).toBe(true);
    expect(connectionDirectionActive({ from: A, to: remoteEnd })).toBe(true);
    expect(withActivity(getConnectionDirection(A, remoteEnd)!)).not.toHaveProperty('inactive');
    expect(connectionAuthority(A, remoteEnd)).toMatchObject({ disabledTools: ['send_file'], link: expect.anything() });
    expect(connectionAuthority(A, Z)).toBeUndefined();

    // Retire p1 and pair anew as p2; existing direction becomes inactive and fails closed.
    const p2 = makePeer();
    env.replace([p2]);
    expect(connectionDirectionActive({ from: A, to: remoteEnd })).toBe(false);
    expect(withActivity(getConnectionDirection(A, remoteEnd)!)).toMatchObject({ inactive: true });
    // A brand-new direction created under p2 (while p1 is retired) MUST be bound to p2 so it is active.
    await setConnectionTools(B, remoteEnd, ['clear_agent']);
    expect(connectionDirectionActive({ from: B, to: remoteEnd })).toBe(true);

    const allSwitches = [...new Set(shared.CONNECTION_SWITCHES.map((s) => s.tool))];
    const inactiveAuth = connectionAuthority(A, remoteEnd)!;
    expect(inactiveAuth).toEqual({
      from: A, to: remoteEnd, disabledTools: allSwitches, updatedAt: getConnectionDirection(A, remoteEnd)!.updatedAt, inactive: true,
    });
    expect(inactiveAuth).not.toHaveProperty('removedByUser');

    // Updating an existing inactive direction does not re-bind it to p2; removedByUser is preserved in authority.
    await setConnectionLink(A, remoteEnd, false);
    await markNetworkDirectionRemovedByUser(A, remoteEnd);
    expect(connectionDirectionActive({ from: A, to: remoteEnd })).toBe(false);
    expect(connectionAuthority(A, remoteEnd)).toMatchObject({
      disabledTools: allSwitches, removedByUser: true, inactive: true,
    });

    // Federation direction overrides inactive pairing authority and read lookup.
    const fedDir: shared.ConnectionDirection = {
      from: A, to: remoteEnd, disabledTools: ['read_output'], updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const resetFed = startFederation({ lookup: (f, t) => (f.agentId === A.agentId && t.agentId === remoteEnd.agentId ? fedDir : undefined) });
    try {
      expect(getConnectionDirection(A, remoteEnd)).toEqual(fedDir);
      expect(deniedConnectionTools(A, remoteEnd)).toEqual(['read_output']);
      expect(connectionAuthority(A, remoteEnd)).toEqual(fedDir);
    } finally {
      resetFed();
    }
  });

  it('reenableConnectionDirection validates existence, skips active/local no-ops, and rebinds inactive pairs', async () => {
    const p1 = makePeer();
    const env = setupPairing([p1]);
    expect(() => reenableConnectionDirection(A, remoteEnd)).toThrow('no longer saved');

    await setConnectionTools(A, B, ['send_file']);
    await setConnectionTools(A, remoteEnd, ['send_file']);
    const changed = vi.fn();
    const unsub = onConnectionGrantsChanged(changed);
    try {
      // Local and already-active remote directions return saved entry without firing listeners.
      expect(reenableConnectionDirection(A, B)).toMatchObject({ disabledTools: ['send_file'] });
      expect(reenableConnectionDirection(A, remoteEnd)).toMatchObject({ disabledTools: ['send_file'] });
      expect(changed).not.toHaveBeenCalled();

      // Unpaired peer cannot be re-enabled.
      env.replace([]);
      expect(() => reenableConnectionDirection(A, remoteEnd)).toThrow(PairingNotCurrentError);
      expect(changed).not.toHaveBeenCalled();

      // Re-paired peer rebinds inactive direction and notifies listeners.
      env.replace([makePeer()]);
      const turned = reenableConnectionDirection(A, remoteEnd);
      expect(turned).toMatchObject({ from: A, to: remoteEnd, disabledTools: ['send_file'] });
      expect(connectionDirectionActive({ from: A, to: remoteEnd })).toBe(true);
      expect(changed).toHaveBeenCalledExactlyOnceWith(A, remoteEnd);
    } finally {
      unsub();
    }
  });

  it('reenableRemoteConnection enforces actorless UI origin, lowercases machine, and turns back on both inactive directions', async () => {
    const p1 = makePeer();
    const env = setupPairing([p1]);
    await setConnectionTools(A, remoteEnd, ['send_file']);
    await setConnectionTools(remoteEnd, A, ['clear_agent']);

    // Non-UI and actor-attributed UI origins are refused.
    expect(() => reenableRemoteConnection(A.agentId, peerFp, remoteEnd.agentId)).toThrow('Only the person');
    expect(() => withSettingsSurface('mcp', undefined, () => reenableRemoteConnection(A.agentId, peerFp, remoteEnd.agentId))).toThrow('Only the person');
    expect(() => withSettingsSurface('ui', 'agent-actor', () => reenableRemoteConnection(A.agentId, peerFp, remoteEnd.agentId))).toThrow('Only the person');

    // Already active -> refuses with "not turned off".
    expect(() => withSettingsSurface('ui', undefined, () => reenableRemoteConnection(A.agentId, peerFp.toUpperCase(), remoteEnd.agentId))).toThrow('not turned off');

    // Retire + re-pair: only inactive directions are re-enabled (handles uppercase machine id).
    env.replace([makePeer()]);
    reenableConnectionDirection(A, remoteEnd);
    const turned = withSettingsSurface('ui', undefined, () => reenableRemoteConnection(A.agentId, peerFp.toUpperCase(), remoteEnd.agentId));
    expect(turned).toHaveLength(1);
    expect(turned[0]).toMatchObject({ from: remoteEnd, to: A, disabledTools: ['clear_agent'] });
    expect(connectionDirectionActive({ from: remoteEnd, to: A })).toBe(true);
  });
});

describe('localConnectionWakeOn, deniedConnectionTools, and inspection reads', () => {
  it('resolves localConnectionWakeOn from saved direction first, falling back to live agent bindings', async () => {
    expect(deniedConnectionTools(A, B)).toBeUndefined();
    expect(localConnectionWakeOn('a', 'b')).toBe(false);

    // Non-agent binding or other target is ignored; agent binding with wake enabled and not disabled allows wake.
    state.bindings = [
      { agentId: 'a', targetId: 'b', targetKind: 'browser', enabledTools: ['wake_agent'] },
      { agentId: 'a', targetId: 'z', targetKind: 'agent', enabledTools: ['wake_agent'] },
    ];
    expect(localConnectionWakeOn('a', 'b')).toBe(false);

    state.bindings.push({ agentId: 'a', targetId: 'b', targetKind: 'agent', enabledTools: ['wake_agent'], disabledTools: ['wake_agent'] });
    expect(localConnectionWakeOn('a', 'b')).toBe(false);

    state.bindings = [{ agentId: 'a', targetId: 'b', targetKind: 'agent', enabledTools: ['wake_agent'], disabledTools: [] }];
    expect(localConnectionWakeOn('a', 'b')).toBe(true);

    // Saved direction overrides live binding (even when saved disables wake).
    await setConnectionTools(A, B, ['send_file'], []);
    expect(deniedConnectionTools(A, B)).toEqual(['send_file']);
    expect(localConnectionWakeOn('a', 'b')).toBe(false);

    await setConnectionTools(A, B, [], ['wake_agent']);
    expect(localConnectionWakeOn('a', 'b')).toBe(true);
  });

  it('listConnectionDirectionsForInspection fails closed on corrupt/version-mismatched/duplicate files and marks activity', () => {
    // Missing file -> empty array without creating a file.
    expect(listConnectionDirectionsForInspection('a')).toEqual([]);
    expect(fs.existsSync(grantsPath())).toBe(false);

    // Unreadable JSON, non-array directions, wrong version, malformed entry, and duplicate direction key all throw.
    for (const payload of [
      '{not-json',
      JSON.stringify({ version: 1, directions: 'bad' }),
      JSON.stringify({ version: 2, directions: [] }),
      JSON.stringify({ version: 1, directions: [{ from: { agentId: '' }, to: B }] }),
      JSON.stringify({
        version: 1,
        directions: [
          { from: A, to: B, disabledTools: [], updatedAt: '2026-01-01T00:00:00.000Z' },
          { from: A, to: B, disabledTools: ['send_file'], updatedAt: '2026-01-02T00:00:00.000Z' },
        ],
      }),
    ]) {
      fs.writeFileSync(grantsPath(), payload);
      expect(() => listConnectionDirectionsForInspection('a')).toThrow('left unchanged');
    }

    // Valid file without version field (undefined) or with version 1 returns matching entries with activity status.
    const peerFp = '11:22:33';
    const p1 = freshSavedPairing({ fingerprint: peerFp, alias: 'P', role: 'member', kind: 'desktop' } as AnnexPeer);
    let peers: AnnexPeer[] = [p1];
    configurePairingBindings({
      peer: (fp) => peers.find((p) => p.fingerprint === fp),
      approved: () => true,
      self: () => 'self',
      file: () => undefined,
    });
    retireEndedPairings(peers, []);
    peers = [];

    fs.writeFileSync(grantsPath(), JSON.stringify({
      directions: [
        { from: A, to: { agentId: 'r', machineId: peerFp }, disabledTools: [], updatedAt: '2026-01-01T00:00:00.000Z' },
        { from: B, to: A, disabledTools: ['send_file'], updatedAt: '2026-01-01T00:00:00.000Z' },
        { from: B, to: Z, disabledTools: [], updatedAt: '2026-01-01T00:00:00.000Z' },
      ],
    }));
    const listed = listConnectionDirectionsForInspection('a');
    expect(listed).toHaveLength(2);
    expect(listed.find((d) => d.from.agentId === 'a')).toMatchObject({ inactive: true });
    expect(listed.find((d) => d.to.agentId === 'a')).not.toHaveProperty('inactive');
  });
});

describe('tools, batch directions, rollback, fill, links, and federation/version guards', () => {
  it('enforces federation read-only and newer-version guards across write APIs', async () => {
    const fedDir: shared.ConnectionDirection = { from: A, to: B, disabledTools: [], updatedAt: '2026-01-01T00:00:00.000Z' };
    const resetFed = startFederation({ lookup: (f, t) => (f.agentId === 'a' && t.agentId === 'b' ? fedDir : undefined) });
    try {
      await expect(setConnectionTools(A, B, [])).rejects.toThrow('cannot be changed');
      await expect(setConnectionDirections([{ from: A, to: B, disabledTools: [], enabledTools: [] }], () => {})).rejects.toThrow('cannot be changed');
      await expect(linkConnectionDirections([{ from: A, to: B }])).rejects.toThrow('cannot be changed');
      await expect(runConnectionMigration('fed-mig', [fedDir])).rejects.toThrow('cannot be changed');
    } finally {
      resetFed();
    }

    await setConnectionTools(A, B, ['send_file']);
    await _setConnectionGrantsVersionForTesting(2);
    await expect(setConnectionTools(A, B, [])).rejects.toThrow('newer Clubhouse');
    await expect(setConnectionDirections([{ from: A, to: B, disabledTools: [], enabledTools: [] }], () => {})).rejects.toThrow('newer Clubhouse');
    await expect(rollBackConnectionDirections([fedDir])).rejects.toThrow('newer Clubhouse');
    const prePrepare = vi.fn(async () => {});
    await expect(linkCardDirections([{ from: A, to: B, disabledTools: [], enabledTools: [] }], { prepare: prePrepare, check: () => {} })).rejects.toThrow('newer Clubhouse');
    expect(prePrepare).not.toHaveBeenCalled();
    await expect(updateAgentNetworkLinks([{ from: A, to: B }], { agentId: 'a', machineId: 'm1' }, 'add')).rejects.toThrow('newer Clubhouse');
    await expect(runConnectionMigration('ver-mig', [fedDir])).rejects.toThrow('newer Clubhouse');
    // Empty rollback and removeConnectionDirections on newer store are safe no-ops leaving entries intact.
    await expect(rollBackConnectionDirections([])).resolves.toBeUndefined();
    await expect(removeConnectionDirections('a')).resolves.toBeUndefined();
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['send_file']);
    expect(readGrants()).toMatchObject({ version: 2 });

    // Concurrent version bump to 2 is also caught under rewriteDirections' lock.
    await _setConnectionGrantsVersionForTesting(1);
    const bump = _setConnectionGrantsVersionForTesting(2);
    const queuedAdd = updateAgentNetworkLinks([{ from: A, to: Z }], { agentId: 'a', machineId: 'm1' }, 'add');
    await bump;
    await expect(queuedAdd).rejects.toThrow('newer Clubhouse');
    expect(getConnectionDirection(A, Z)).toBeUndefined();

    // Missing version field (undefined) is still writable by rewriteDirections.
    fs.writeFileSync(grantsPath(), JSON.stringify({ directions: [] }));
    resetAllSettingsStoresForTests();
    await expect(updateAgentNetworkLinks([{ from: A, to: Z }], { agentId: 'a', machineId: 'm1' }, 'add')).resolves.toHaveLength(1);
  });

  it('preserves direction metadata in setConnectionTools and supports preconditions and removeConnectionDirection', async () => {
    const owner = { agentId: 'a', machineId: 'm1' };
    await updateAgentNetworkLinks([{ from: A, to: B }], owner, 'add', [['send_file']]);
    await setConnectionLink(A, B, true);
    await setConnectionTools(A, B, ['send_file'], ['wake_agent']);

    // Omitting enabledTools keeps prior enabledTools and preserves link + agentLinks; no removedByUser added.
    const seenCurrent: Array<shared.ConnectionDirection | undefined> = [];
    const seenCommitted: Array<readonly shared.ConnectionDirection[]> = [];
    await setConnectionTools(A, B, ['clear_agent'], undefined, {
      prepare: async () => {},
      check: () => {},
      direction: (_f, _t, current) => { seenCurrent.push(current); },
      committed: (w) => { seenCommitted.push(w); },
    });
    expect(seenCurrent[0]).toMatchObject({ disabledTools: ['send_file'], enabledTools: ['wake_agent'] });
    expect(seenCommitted[0]).toHaveLength(1);
    const saved = getConnectionDirection(A, B)!;
    expect(saved).toMatchObject({ disabledTools: ['clear_agent'], enabledTools: ['wake_agent'], link: expect.anything(), agentLinks: [expect.objectContaining(owner)] });
    expect(saved).not.toHaveProperty('removedByUser');

    // Explicit empty enabledTools omits enabledTools key cleanly on disk as well.
    await setConnectionTools(A, B, ['clear_agent'], []);
    expect(getConnectionDirection(A, B)).not.toHaveProperty('enabledTools');
    expect(readGrants().directions[0]).not.toHaveProperty('enabledTools');

    // Preserves removedByUser when present.
    await setConnectionLink(A, B, false);
    await updateAgentNetworkLinks([{ from: A, to: B }], owner, 'remove');
    await markNetworkDirectionRemovedByUser(A, B);
    await setConnectionTools(A, B, ['compact_agent']);
    expect(getConnectionDirection(A, B)?.removedByUser).toBe(true);

    // removeConnectionDirection removes existing entry (notifies, no null left on disk) and no-ops when absent.
    const changed = vi.fn();
    const unsub = onConnectionGrantsChanged(changed);
    try {
      expect(await removeConnectionDirection(A, B)).toBeNull();
      expect(getConnectionDirection(A, B)).toBeUndefined();
      expect(readGrants().directions).toEqual([]);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(await removeConnectionDirection(A, B)).toBeNull();
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }

    // committed precondition receives [] (not [null]) when update returns null.
    const committedEmpty: Array<readonly shared.ConnectionDirection[]> = [];
    expect(await setConnectionLink(Z, B, false, [], {
      prepare: async () => {},
      check: () => {},
      committed: (w) => { committedEmpty.push(w); },
    })).toBeNull();
    expect(committedEmpty).toEqual([[]]);
  });

  it('handles setConnectionDirections guard filtering, author tagging, metadata preservation, and rollBackConnectionDirections', async () => {
    const owner = { agentId: 'a', machineId: 'm1' };
    await setConnectionLink(A, B, true, ['send_file']);
    await updateAgentNetworkLinks([{ from: A, to: B }], owner, 'add');
    await linkCardDirections([{ from: B, to: A, disabledTools: ['send_file'], enabledTools: [] }]);
    await setConnectionTools(Z, A, ['clear_agent']);
    await markNetworkDirectionRemovedByUser(Z, A);
    await setConnectionTools(A, Z, ['read_output']);

    const changed = vi.fn();
    const unsub = onConnectionGrantsChanged(changed);
    try {
      const written = await setConnectionDirections(
        [
          { from: A, to: B, disabledTools: ['compact_agent'], enabledTools: ['wake_agent'] },
          { from: B, to: A, disabledTools: ['clear_agent'], enabledTools: [] },
          { from: Z, to: A, disabledTools: ['send_file'], enabledTools: [] },
          { from: A, to: Z, disabledTools: [], enabledTools: [] },
        ],
        (current, change) => {
          if (change.from.agentId === 'a' && change.to.agentId === 'z') {
            expect(current?.disabledTools).toEqual(['read_output']);
            return false;
          }
          return undefined;
        },
      );
      expect(written).toHaveLength(3);
      expect(changed).toHaveBeenCalledTimes(3);
      expect(getConnectionDirection(A, B)).toMatchObject({
        disabledTools: ['compact_agent'], enabledTools: ['wake_agent'], setBy: 'dispatcher',
        link: expect.anything(), agentLinks: [expect.objectContaining(owner)],
      });
      expect(getConnectionDirection(A, B)).not.toHaveProperty('removedByUser');
      expect(getConnectionDirection(B, A)).toMatchObject({ disabledTools: ['clear_agent'], setBy: 'dispatcher', cardLink: expect.anything() });
      expect(getConnectionDirection(B, A)).not.toHaveProperty('enabledTools');
      expect((readGrants().directions as Array<{ from?: { agentId?: string }; to?: { agentId?: string } }>).find((d) => d.from?.agentId === 'b' && d.to?.agentId === 'a')).not.toHaveProperty('enabledTools');
      expect(getConnectionDirection(B, A)).not.toHaveProperty('link');
      expect(getConnectionDirection(Z, A)).toMatchObject({ disabledTools: ['send_file'], setBy: 'dispatcher', removedByUser: true });
      // Guard-skipped direction kept untouched.
      expect(getConnectionDirection(A, Z)?.disabledTools).toEqual(['read_output']);

      // options.agentId tags setByAgent instead of setBy: 'dispatcher'.
      const byAgent = await setConnectionDirections(
        [{ from: Z, to: B, disabledTools: ['send_file'], enabledTools: [] }],
        () => {},
        { agentId: 'actor-1' },
      );
      expect(byAgent[0]).toMatchObject({ setByAgent: 'actor-1' });
      expect(byAgent[0]).not.toHaveProperty('setBy');

      // rollBackConnectionDirections normalizes written entries before comparing so metadata key order
      // (agentLinks, cardLink, removedByUser) or endpoint key order ({ machineId, agentId }) still rolls back,
      // while intervening user edits, malformed stored entries, and invalid written entries stay safe.
      const reversedFrom = { machineId: 'm-rev', agentId: 'rb-remote' } as shared.AgentAddress;
      const reversedWritten = await setConnectionDirections(
        [{ from: reversedFrom, to: B, disabledTools: ['send_file'], enabledTools: [] }],
        () => {},
      );
      await setConnectionTools(B, A, ['read_output']); // intervening user edit on cardLink-bearing B->A
      const raw = readGrants();
      raw.directions.push({ from: { agentId: '' }, to: B });
      fs.writeFileSync(grantsPath(), JSON.stringify({ version: 1, directions: raw.directions }));
      resetAllSettingsStoresForTests();

      changed.mockClear();
      const invalidWritten = { from: { agentId: '' }, to: B, disabledTools: [], updatedAt: '2026-01-01T00:00:00.000Z' };
      await rollBackConnectionDirections([...written, ...reversedWritten, invalidWritten]);
      expect(changed).toHaveBeenCalledTimes(5);
      // A->B (link + agentLinks), Z->A (removedByUser), and reversedFrom->B all rolled back cleanly.
      expect(getConnectionDirection(A, B)).toBeUndefined();
      expect(getConnectionDirection(Z, A)).toBeUndefined();
      expect(getConnectionDirection(reversedFrom, B)).toBeUndefined();
      // Intervening user edit on B->A was NOT rolled back, and malformed raw entry stayed intact.
      expect(getConnectionDirection(B, A)?.disabledTools).toEqual(['read_output']);
      expect(readGrants().directions.some((d) => (d as { from?: { agentId?: string } }).from?.agentId === '')).toBe(true);

      // cardLink-bearing direction written by setConnectionDirections also rolls back when unmodified.
      const cardOnly = await setConnectionDirections(
        [{ from: B, to: A, disabledTools: ['compact_agent'], enabledTools: [] }],
        () => {},
      );
      expect(cardOnly[0].cardLink).toBeDefined();
      await rollBackConnectionDirections(cardOnly);
      expect(getConnectionDirection(B, A)).toBeUndefined();

      // rollBackConnectionDirections handles non-array directions in file gracefully.
      fs.writeFileSync(grantsPath(), JSON.stringify({ version: 1, directions: 'not-array' }));
      resetAllSettingsStoresForTests();
      await expect(rollBackConnectionDirections(cardOnly)).resolves.toBeUndefined();
    } finally {
      unsub();
    }
  });

  it('fills absent directions via fillConnectionTools and toggles setConnectionLink preserving existing fields', async () => {
    const changed = vi.fn();
    const unsub = onConnectionGrantsChanged(changed);
    try {
      expect(await fillConnectionTools(A, B, ['clear_agent'], ['wake_agent'])).toBe(true);
      expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: ['clear_agent'], enabledTools: ['wake_agent'] });
      expect(await fillConnectionTools(A, B, ['send_file'], [])).toBe(false);
      expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['clear_agent']);

      expect(await fillConnectionTools(B, A, ['compact_agent'])).toBe(true);
      expect(getConnectionDirection(B, A)).not.toHaveProperty('enabledTools');
      expect((readGrants().directions as Array<{ from?: { agentId?: string }; to?: { agentId?: string } }>).find((d) => d.from?.agentId === 'b' && d.to?.agentId === 'a')).not.toHaveProperty('enabledTools');
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      unsub();
    }

    // setConnectionLink: off on absent returns null; on uses defaultTools when absent, preserves existing link/tools/cardLink when present.
    expect(await setConnectionLink(Z, A, false)).toBeNull();
    await setConnectionLink(Z, A, true, ['send_file']);
    expect(getConnectionDirection(Z, A)).toMatchObject({ disabledTools: ['send_file'], link: expect.anything() });
    const originalCreatedAt = getConnectionDirection(Z, A)!.link!.createdAt;

    await linkCardDirections([{ from: Z, to: B, disabledTools: ['clear_agent'], enabledTools: ['wake_agent'] }]);
    await setConnectionLink(Z, B, true, ['read_output']);
    expect(getConnectionDirection(Z, B)).toMatchObject({
      disabledTools: ['clear_agent'], enabledTools: ['wake_agent'], cardLink: expect.anything(), link: expect.anything(),
    });
    await setConnectionLink(Z, A, true, ['read_output']);
    expect(getConnectionDirection(Z, A)?.link?.createdAt).toBe(originalCreatedAt);

    // Turning link off clears link while keeping disabledTools and cardLink.
    await setConnectionLink(Z, B, false);
    expect(getConnectionDirection(Z, B)?.link).toBeUndefined();
    expect(getConnectionDirection(Z, B)).toMatchObject({ disabledTools: ['clear_agent'], cardLink: expect.anything() });
  });

  it('handles linkConnectionDirections empty, already-linked, precondition, and removedByUser timestamp bump', async () => {
    const rename = vi.spyOn(fs.promises, 'rename');
    const emptyPrepare = vi.fn(async () => {});
    const emptyCommitted = vi.fn();
    expect(await linkConnectionDirections([], { prepare: emptyPrepare, check: () => {}, committed: emptyCommitted })).toEqual([]);
    expect(rename).not.toHaveBeenCalled();
    expect(emptyPrepare).not.toHaveBeenCalled();
    expect(emptyCommitted).not.toHaveBeenCalled();

    const future = '2099-01-01T00:00:00.000Z';
    await putConnectionDirection({
      from: A, to: B, disabledTools: ['send_file'], removedByUser: true,
      cardLink: { createdAt: '2026-01-01T00:00:00.000Z' },
      agentLinks: [{ agentId: 'x', machineId: 'm1', createdAt: '2026-01-01T00:00:00.000Z', removedAt: '2026-01-02T00:00:00.000Z' }],
      updatedAt: future,
    });

    const seen: Array<shared.ConnectionDirection | undefined> = [];
    const written = await linkConnectionDirections([{ from: A, to: B }], {
      prepare: async () => {},
      check: () => {},
      direction: (_f, _t, cur) => { seen.push(cur); },
    });
    expect(seen[0]?.removedByUser).toBe(true);
    expect(written).toHaveLength(1);
    const linked = getConnectionDirection(A, B)!;
    expect(Date.parse(linked.updatedAt)).toBe(Date.parse(future) + 1);
    expect(linked.link?.createdAt).toBe(linked.updatedAt);
    expect(linked.removedByUser).toBeUndefined();
    expect(linked.cardLink).toBeDefined();
    expect(linked.agentLinks).toHaveLength(1);
    expect(linked).not.toHaveProperty('enabledTools');
    expect(readGrants().directions[0]).not.toHaveProperty('enabledTools');

    // Re-linking already linked pair performs no write.
    rename.mockClear();
    expect(await linkConnectionDirections([{ from: A, to: B }])).toEqual([]);
    expect(rename).not.toHaveBeenCalled();
  });
});

describe('agent network links, user removal tombstones, card links, and sync merge', () => {
  const owner = { agentId: 'a', machineId: 'm1' };
  const other = { agentId: 'other', machineId: 'm1' };
  const remoteFrom = { agentId: 'r', machineId: 'm2' };

  it('enforces updateAgentNetworkLinks ownership, remote-sender protection, 50-source cap, and monotonic timestamps', async () => {
    const changed = vi.fn();
    const unsub = onConnectionGrantsChanged(changed);
    try {
      // Adding without disabled sets NEW_CONNECTION_SWITCHES and setByAgent; adding second owner without disabled keeps first setByAgent.
      await updateAgentNetworkLinks([{ from: A, to: B }], owner, 'add');
      expect(changed).toHaveBeenCalledTimes(1);
      expect(getConnectionDirection(A, B)).toMatchObject({
        disabledTools: [...shared.NEW_CONNECTION_SWITCHES.disabledTools],
        setByAgent: owner.agentId,
      });

      // Action 'tools' allowed for sole active owner with matching setByAgent without removing agentLinks.
      await updateAgentNetworkLinks([{ from: A, to: B }], owner, 'tools', [['read_output']]);
      expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['read_output']);
      expect(getConnectionDirection(A, B)?.agentLinks?.[0].removedAt).toBeUndefined();

      // Re-adding an already-active owner leaves its original createdAt intact.
      const priorCreated = '2026-01-01T00:00:00.000Z';
      await putConnectionDirection({
        from: { agentId: 'same-add' }, to: B, disabledTools: [], setByAgent: owner.agentId,
        agentLinks: [{ ...owner, createdAt: priorCreated }], updatedAt: priorCreated,
      });
      await updateAgentNetworkLinks([{ from: { agentId: 'same-add' }, to: B }], owner, 'add');
      expect(getConnectionDirection({ agentId: 'same-add' }, B)?.agentLinks?.[0].createdAt).toBe(priorCreated);

      // Non-maker cannot edit tools or remove.
      await expect(updateAgentNetworkLinks([{ from: A, to: B }], other, 'tools', [[]])).rejects.toThrow('did not make');
      await expect(updateAgentNetworkLinks([{ from: A, to: B }], other, 'remove')).rejects.toThrow('did not make');

      // Adding with disabled is refused when ANY single protection holds (link, cardLink, active links, or other setByAgent).
      await expect(updateAgentNetworkLinks([{ from: A, to: B }], owner, 'add', [['send_file']])).rejects.toThrow('already has saved switches');
      await putConnectionDirection({
        from: { agentId: 'only-link' }, to: B, disabledTools: [], setByAgent: owner.agentId,
        link: { createdAt: priorCreated }, updatedAt: priorCreated,
      });
      await expect(updateAgentNetworkLinks([{ from: { agentId: 'only-link' }, to: B }], owner, 'add', [['send_file']])).rejects.toThrow('already has saved switches');
      await putConnectionDirection({
        from: { agentId: 'only-card' }, to: B, disabledTools: [], setByAgent: owner.agentId,
        cardLink: { createdAt: priorCreated }, updatedAt: priorCreated,
      });
      await expect(updateAgentNetworkLinks([{ from: { agentId: 'only-card' }, to: B }], owner, 'add', [['send_file']])).rejects.toThrow('already has saved switches');
      await putConnectionDirection({
        from: { agentId: 'only-setby' }, to: B, disabledTools: [], setByAgent: other.agentId,
        updatedAt: priorCreated,
      });
      await expect(updateAgentNetworkLinks([{ from: { agentId: 'only-setby' }, to: B }], owner, 'add', [['send_file']])).rejects.toThrow('already has saved switches');

      // Adding second owner without disabled preserves owner's setByAgent.
      await updateAgentNetworkLinks([{ from: A, to: B }], other, 'add');
      expect(getConnectionDirection(A, B)?.setByAgent).toBe(owner.agentId);

      // With ONLY cardLink present (even when owner is sole active maker and setByAgent === owner.agentId), 'tools' is refused.
      await putConnectionDirection({
        from: B, to: A, disabledTools: ['send_file'], setByAgent: owner.agentId,
        cardLink: { createdAt: priorCreated }, agentLinks: [{ ...owner, createdAt: priorCreated }], updatedAt: priorCreated,
      });
      await expect(updateAgentNetworkLinks([{ from: B, to: A }], owner, 'tools', [[]])).rejects.toThrow('owns these switches');

      // Remote sender requires agentToolsProtected === false for 'tools' edits.
      await updateAgentNetworkLinks([{ from: remoteFrom, to: B }], owner, 'add', [['send_file']]);
      await expect(updateAgentNetworkLinks([{ from: remoteFrom, to: B }], owner, 'tools', [[]])).rejects.toThrow('owns these switches');
      await putConnectionDirection({
        ...getConnectionDirection(remoteFrom, B)!,
        agentToolsProtected: false,
        updatedAt: '2099-01-01T00:00:00.000Z',
      });
      await updateAgentNetworkLinks([{ from: remoteFrom, to: B }], owner, 'tools', [['clear_agent']]);
      expect(getConnectionDirection(remoteFrom, B)?.disabledTools).toEqual(['clear_agent']);

      // Re-adding own removed source with future removedAt advances createdAt past removedAt + 1
      // without being skewed by another agent's farther-future removedAt on the same machine.
      const futureRemoved = '2099-05-01T00:00:00.000Z';
      const fartherFuture = '2099-12-01T00:00:00.000Z';
      await putConnectionDirection({
        from: Z, to: B, disabledTools: ['send_file'], setByAgent: owner.agentId,
        agentLinks: [
          { ...owner, createdAt: '2026-01-01T00:00:00.000Z', removedAt: futureRemoved },
          { ...other, createdAt: '2026-01-01T00:00:00.000Z', removedAt: fartherFuture },
        ],
        updatedAt: '2026-01-02T00:00:00.000Z',
      });
      await updateAgentNetworkLinks([{ from: Z, to: B }], owner, 'add', [['compact_agent']]);
      const readded = getConnectionDirection(Z, B)!.agentLinks!.find((l) => l.agentId === owner.agentId)!;
      expect(Date.parse(readded.createdAt)).toBe(Date.parse(futureRemoved) + 1);
      expect(getConnectionDirection(Z, B)?.disabledTools).toEqual(['compact_agent']);

      await updateAgentNetworkLinks([{ from: Z, to: B }], owner, 'remove');
      const removed = getConnectionDirection(Z, B)!.agentLinks!.find((l) => l.agentId === owner.agentId)!;
      expect(Date.parse(removed.removedAt!)).toBe(Date.parse(readded.createdAt) + 1);

      // 50-source cap: 50th distinct owner succeeds, 51st throws, but existing removed owner among the 50 can still re-add.
      const fiftyLinks = Array.from({ length: 49 }, (_, i) => ({
        agentId: `maker-${i}`, machineId: 'm1', createdAt: '2026-01-01T00:00:00.000Z', removedAt: '2026-01-02T00:00:00.000Z',
      }));
      await putConnectionDirection({
        from: Z, to: A, disabledTools: [], agentLinks: fiftyLinks, updatedAt: '2026-01-02T00:00:00.000Z',
      });
      await updateAgentNetworkLinks([{ from: Z, to: A }], { agentId: 'maker-49', machineId: 'm1' }, 'add');
      expect(getConnectionDirection(Z, A)?.agentLinks).toHaveLength(50);
      await expect(updateAgentNetworkLinks([{ from: Z, to: A }], { agentId: 'maker-50', machineId: 'm1' }, 'add')).rejects.toThrow('too many saved agent sources');
      // Existing removed maker-0 can still re-add even at 50 entries.
      await updateAgentNetworkLinks([{ from: Z, to: A }], { agentId: 'maker-0', machineId: 'm1' }, 'add');
      expect(getConnectionDirection(Z, A)?.agentLinks).toHaveLength(50);

      // Malformed non-array directions container fails rewriteDirections.
      const raw = JSON.stringify({ version: 1, directions: 'not-a-list' });
      fs.writeFileSync(grantsPath(), raw);
      resetAllSettingsStoresForTests();
      await expect(updateAgentNetworkLinks([{ from: A, to: B }], owner, 'add')).rejects.toThrow('invalid');
    } finally {
      unsub();
    }
  });

  it('marks, removes, and clears user-removed agent network sources with monotonic timestamps', async () => {
    // markNetworkDirectionRemovedByUser: no-op (returning existing entry, not null) while any source holds it.
    expect(await markNetworkDirectionRemovedByUser(A, B)).toBeNull();
    await setConnectionLink(A, B, true);
    const keptWhileLinked = await markNetworkDirectionRemovedByUser(A, B);
    expect(keptWhileLinked).not.toBeNull();
    expect(keptWhileLinked?.removedByUser).toBeUndefined();
    await setConnectionLink(A, B, false);

    await linkCardDirections([{ from: A, to: B, disabledTools: [], enabledTools: [] }]);
    expect((await markNetworkDirectionRemovedByUser(A, B))?.removedByUser).toBeUndefined();
    await removeCardDirection(A, B);

    await updateAgentNetworkLinks([{ from: A, to: B }], owner, 'add');
    expect((await markNetworkDirectionRemovedByUser(A, B))?.removedByUser).toBeUndefined();

    // removeAgentNetworkSources with byUser: false omits removedByUser; already-removed links stay untouched.
    const futureCreated = '2099-02-01T00:00:00.000Z';
    const priorRemoved = { agentId: 'old', machineId: 'm1', createdAt: '2026-01-01T00:00:00.000Z', removedAt: '2026-01-02T00:00:00.000Z' };
    await putConnectionDirection({
      from: A, to: Z, disabledTools: [],
      agentLinks: [priorRemoved, { ...owner, createdAt: futureCreated }],
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    await removeAgentNetworkSources(A, Z, { byUser: false });
    const nonUserRemoved = getConnectionDirection(A, Z)!.agentLinks!;
    expect(nonUserRemoved[0]).toEqual(priorRemoved);
    expect(nonUserRemoved[1].removedByUser).toBeUndefined();
    expect(Date.parse(nonUserRemoved[1].removedAt!)).toBe(Date.parse(futureCreated) + 1);
    // No active links left -> no-op.
    const changed = vi.fn();
    const unsub = onConnectionGrantsChanged(changed);
    try {
      await removeAgentNetworkSources(A, Z);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      unsub();
    }

    // Default removeAgentNetworkSources sets removedByUser: true and blocks agent 'add'.
    await removeAgentNetworkSources(A, B);
    expect(getConnectionDirection(A, B)?.agentLinks?.[0].removedByUser).toBe(true);
    await expect(updateAgentNetworkLinks([{ from: A, to: B }], other, 'add')).rejects.toThrow('user removed an agent source');

    // markNetworkDirectionRemovedByUser now succeeds, clears setByAgent, bumps updatedAt, and blocks 'add'.
    const futureUpdated = '2099-03-01T00:00:00.000Z';
    await putConnectionDirection({ ...getConnectionDirection(A, B)!, updatedAt: futureUpdated });
    const marked = await markNetworkDirectionRemovedByUser(A, B);
    expect(marked?.removedByUser).toBe(true);
    expect(marked?.setByAgent).toBeUndefined();
    expect(Date.parse(marked!.updatedAt)).toBe(Date.parse(futureUpdated) + 1);
    await expect(updateAgentNetworkLinks([{ from: A, to: B }], other, 'add')).rejects.toThrow('user removed this connection');

    // clearUserRemovedAgentNetworkSources: no-op when absent or no removedByUser links.
    expect(await clearUserRemovedAgentNetworkSources(Z, A)).toBeNull();
    expect(await clearUserRemovedAgentNetworkSources(A, Z)).toBeNull();

    // Clears removedByUser and bumps removedAt past future removedAt (and createdAt when removedAt absent), keeping other links untouched.
    const futureLinkRemoved = '2099-04-01T00:00:00.000Z';
    await putConnectionDirection({
      from: B, to: Z, disabledTools: [],
      agentLinks: [
        { ...owner, createdAt: '2026-01-01T00:00:00.000Z', removedAt: futureLinkRemoved, removedByUser: true },
        { agentId: 'no-ts', machineId: 'm1', createdAt: futureLinkRemoved, removedByUser: true },
        priorRemoved,
      ],
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    const clearChanged = vi.fn();
    const unsubClear = onConnectionGrantsChanged(clearChanged);
    let cleared: shared.ConnectionDirection | null = null;
    try {
      // Two concurrent clear calls: only the first modifies; the second sees none remaining under the lock and no-ops.
      const [firstClear, secondClear] = await Promise.all([
        clearUserRemovedAgentNetworkSources(B, Z),
        clearUserRemovedAgentNetworkSources(B, Z),
      ]);
      cleared = firstClear;
      expect(secondClear).not.toBeNull();
      expect(clearChanged).toHaveBeenCalledTimes(1);
    } finally {
      unsubClear();
    }
    expect(cleared?.agentLinks?.[0].removedByUser).toBeUndefined();
    expect(Date.parse(cleared!.agentLinks![0].removedAt!)).toBe(Date.parse(futureLinkRemoved) + 1);
    expect(cleared?.agentLinks?.[1].removedByUser).toBeUndefined();
    expect(Date.parse(cleared!.agentLinks![1].removedAt!)).toBe(Date.parse(futureLinkRemoved) + 1);
    expect(cleared?.agentLinks?.[2]).toEqual(priorRemoved);
  });

  it('validates linkCardDirections, preserves unknown future switches, clears removedByUser, and no-ops removeCardDirection', async () => {
    await expect(linkCardDirections([{ from: { agentId: '' }, to: B, disabledTools: [], enabledTools: [] }])).rejects.toThrow('invalid');

    const future = '2099-06-01T00:00:00.000Z';
    await putConnectionDirection({
      from: A, to: B, disabledTools: ['send_file', 'future_disabled_tool'], enabledTools: ['wake_agent', 'future_enabled_tool'],
      setBy: 'dispatcher', setByAgent: 'a', removedByUser: true, updatedAt: future,
    });
    const seen: Array<shared.ConnectionDirection | undefined> = [];
    const [linked] = await linkCardDirections(
      [{ from: A, to: B, disabledTools: ['clear_agent'], enabledTools: [] }],
      { prepare: async () => {}, check: () => {}, direction: (_f, _t, cur) => { seen.push(cur); } },
    );
    expect(seen[0]?.removedByUser).toBe(true);
    expect(Date.parse(linked.updatedAt)).toBe(Date.parse(future) + 1);
    expect(linked.cardLink?.createdAt).toBe(linked.updatedAt);
    expect(linked.removedByUser).toBeUndefined();
    expect(linked.setBy).toBeUndefined();
    expect(linked.setByAgent).toBeUndefined();
    // Known switches replaced by selection; unknown future switches preserved.
    expect(linked.disabledTools).toEqual(['clear_agent', 'future_disabled_tool']);
    expect(linked.enabledTools).toEqual(['future_enabled_tool']);

    // Already has cardLink or active agentLinks -> rejected.
    await expect(linkCardDirections([{ from: A, to: B, disabledTools: [], enabledTools: [] }])).rejects.toThrow('already connected');
    await updateAgentNetworkLinks([{ from: B, to: A }], owner, 'add');
    await expect(linkCardDirections([{ from: B, to: A, disabledTools: [], enabledTools: [] }])).rejects.toThrow('already connected');

    // removeCardDirection on direction without cardLink is a no-op (no listener fired).
    const changed = vi.fn();
    const unsub = onConnectionGrantsChanged(changed);
    try {
      await removeCardDirection(B, A);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      unsub();
    }
  });

  it('merges agentLinks tombstones, tie-breakers, reconnect permissions, protection state, and 50-link cap in putConnectionDirection', async () => {
    const t1 = '2026-01-01T00:00:00.000Z';
    const t2 = '2026-01-02T00:00:00.000Z';
    const t3 = '2026-01-03T00:00:00.000Z';
    const t4 = '2026-01-04T00:00:00.000Z';

    // 1. Prior removedByUser ignores active incoming (no removedAt) even if newer.
    await putConnectionDirection({
      from: A, to: B, disabledTools: [], agentToolsProtected: true,
      agentLinks: [{ ...owner, createdAt: t1, removedAt: t2, removedByUser: true }],
      updatedAt: t2,
    });
    expect(await putConnectionDirection({
      from: A, to: B, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t4 }],
      updatedAt: t2,
    })).toBe(false);
    expect(getConnectionDirection(A, B)?.agentLinks?.[0]).toMatchObject({ removedAt: t2, removedByUser: true });

    // 2. Incoming newer non-user removal tombstone WITHOUT allowUserReconnect retains removedByUser: true.
    expect(await putConnectionDirection({
      from: A, to: B, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t1, removedAt: t3 }],
      updatedAt: t2,
    })).toBe(true);
    expect(getConnectionDirection(A, B)?.agentLinks?.[0]).toMatchObject({ removedAt: t3, removedByUser: true });
    // Prior agentToolsProtected preserved when incoming omits it.
    expect(getConnectionDirection(A, B)?.agentToolsProtected).toBe(true);

    // 3. Incoming newer removal tombstone WITH allowUserReconnect clears removedByUser ONLY when incoming itself is not removedByUser.
    expect(await putConnectionDirection({
      from: A, to: B, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t1, removedAt: t4, removedByUser: true }],
      updatedAt: t2,
    }, { allowUserReconnect: true })).toBe(true);
    expect(getConnectionDirection(A, B)?.agentLinks?.[0]).toMatchObject({ removedAt: t4, removedByUser: true });

    const t5 = '2026-01-05T00:00:00.000Z';
    expect(await putConnectionDirection({
      from: A, to: B, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t1, removedAt: t5 }],
      updatedAt: t2,
    }, { allowUserReconnect: true })).toBe(true);
    expect(getConnectionDirection(A, B)?.agentLinks?.[0].removedByUser).toBeUndefined();
    expect(getConnectionDirection(A, B)?.agentLinks?.[0].removedAt).toBe(t5);

    // 4. Older incoming link does NOT overwrite newer prior link; active incoming with newer createdAt replaces active prior;
    //    equal-timestamp removal tombstone wins over active prior.
    await putConnectionDirection({
      from: B, to: A, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t2 }],
      updatedAt: t2,
    });
    expect(getConnectionDirection(B, A)).not.toHaveProperty('agentToolsProtected');
    // Newer active incoming (no removedAt) replaces older active prior
    expect(await putConnectionDirection({
      from: B, to: A, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t3, name: 'NewerActive' }],
      updatedAt: t2,
    })).toBe(true);
    expect(getConnectionDirection(B, A)?.agentLinks?.[0]).toMatchObject({ createdAt: t3, name: 'NewerActive' });
    // Older incoming ignored
    expect(await putConnectionDirection({
      from: B, to: A, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t1, removedAt: t1 }],
      updatedAt: t2,
    })).toBe(false);
    // Equal createdAt (active) ignored
    expect(await putConnectionDirection({
      from: B, to: A, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t3, name: 'ShouldNotReplace' }],
      updatedAt: t2,
    })).toBe(false);
    expect(getConnectionDirection(B, A)?.agentLinks?.[0].name).toBe('NewerActive');
    // Tie-breaker: removedAt === prior.createdAt replaces active prior
    expect(await putConnectionDirection({
      from: B, to: A, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t3, removedAt: t3 }],
      updatedAt: t2,
    })).toBe(true);
    expect(getConnectionDirection(B, A)?.agentLinks?.[0].removedAt).toBe(t3);
    // Once prior has removedAt (t4 > createdAt t1), incoming with removedAt t2 (t1 < t2 < t4) must NOT overwrite it
    await putConnectionDirection({
      from: B, to: A, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t1, removedAt: t4 }],
      updatedAt: t2,
    });
    expect(await putConnectionDirection({
      from: B, to: A, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t1, removedAt: t2, name: 'OlderRemoval' }],
      updatedAt: t2,
    })).toBe(false);
    expect(getConnectionDirection(B, A)?.agentLinks?.[0].removedAt).toBe(t4);
    // Once prior already has removedAt, equal-timestamp incoming does not overwrite it
    expect(await putConnectionDirection({
      from: B, to: A, disabledTools: [],
      agentLinks: [{ ...owner, createdAt: t1, removedAt: t4, name: 'NoOverwrite' }],
      updatedAt: t2,
    })).toBe(false);

    // 5. Merge cap at 50 links: 50 succeeds, 51 rejects.
    const fortyLinks = Array.from({ length: 40 }, (_, i) => ({ agentId: `a-${i}`, machineId: 'm1', createdAt: t1 }));
    const tenLinks = Array.from({ length: 10 }, (_, i) => ({ agentId: `b-${i}`, machineId: 'm1', createdAt: t1 }));
    await putConnectionDirection({ from: Z, to: A, disabledTools: [], agentLinks: fortyLinks, updatedAt: t1 });
    expect(await putConnectionDirection({ from: Z, to: A, disabledTools: [], agentLinks: tenLinks, updatedAt: t1 })).toBe(true);
    expect(getConnectionDirection(Z, A)?.agentLinks).toHaveLength(50);
    await expect(putConnectionDirection({
      from: Z, to: A, disabledTools: [],
      agentLinks: [{ agentId: 'overflow', machineId: 'm1', createdAt: t1 }],
      updatedAt: t1,
    })).rejects.toThrow('too many saved agent sources');
  });
});

describe('removeConnectionDirections options and one-time migrations', () => {
  it('supports array agentIds and keepOtherMachines filtering for remote endpoints and agentLinks', async () => {
    const remoteTo = { agentId: 'r1', machineId: 'm1' };
    const remoteFrom = { agentId: 'r2', machineId: 'm2' };
    await setConnectionTools(A, B, ['send_file']);
    await setConnectionTools(A, remoteTo, ['send_file']);
    await setConnectionTools(remoteFrom, A, ['send_file']);
    await updateAgentNetworkLinks([{ from: A, to: Z }], { agentId: 'creator', machineId: 'm1' }, 'add');
    await setConnectionTools({ agentId: 'c' }, { agentId: 'd' }, ['clear_agent']);

    await removeConnectionDirections(['a', 'c'], { keepOtherMachines: true });
    // Purely local A->B and c->d are removed; remote-to, remote-from, and agentLinks-bearing A->Z stay.
    expect(getConnectionDirection(A, B)).toBeUndefined();
    expect(getConnectionDirection({ agentId: 'c' }, { agentId: 'd' })).toBeUndefined();
    expect(getConnectionDirection(A, remoteTo)).toBeDefined();
    expect(getConnectionDirection(remoteFrom, A)).toBeDefined();
    expect(getConnectionDirection(A, Z)).toBeDefined();

    // Single-string multi-character agentId must match exact id, never individual characters.
    await removeConnectionDirections('az');
    expect(getConnectionDirection(A, Z)).toBeDefined();

    // Without keepOtherMachines, all entries touching 'a' are removed.
    await removeConnectionDirections('a');
    expect(listConnectionDirections('a')).toEqual([]);
  });

  it('runs one-time migrations atomically with replaceIf, skips duplicates, and handles absent or non-string migration markers', async () => {
    // Runs cleanly when file.migrations is absent (undefined).
    const initialMig: shared.ConnectionDirection = { from: Z, to: B, disabledTools: ['send_file'], updatedAt: '2026-01-01T00:00:00.000Z' };
    expect(await runConnectionMigration('mig-0', [initialMig])).toEqual([initialMig]);
    expect(connectionMigrationDone('mig-0')).toBe(true);

    fs.writeFileSync(grantsPath(), JSON.stringify({
      version: 1,
      directions: [{ from: A, to: B, disabledTools: ['send_file'], updatedAt: '2026-01-01T00:00:00.000Z' }],
      migrations: ['older-mig', 123, null],
    }));
    resetAllSettingsStoresForTests();

    expect(connectionMigrationDone('older-mig')).toBe(true);
    expect(connectionMigrationDone('mig-1')).toBe(false);

    const changed = vi.fn();
    const unsub = onConnectionGrantsChanged(changed);
    try {
      const dirAB: shared.ConnectionDirection = { from: A, to: B, disabledTools: ['clear_agent'], updatedAt: '2026-01-02T00:00:00.000Z' };
      const dirBA: shared.ConnectionDirection = { from: B, to: A, disabledTools: ['compact_agent'], updatedAt: '2026-01-02T00:00:00.000Z' };

      // Default replaceIf keeps existing A->B and writes absent B->A.
      const first = await runConnectionMigration('mig-1', [dirAB, dirBA]);
      expect(first).toEqual([dirBA]);
      expect(connectionMigrationDone('mig-1')).toBe(true);
      expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['send_file']);
      expect(getConnectionDirection(B, A)?.disabledTools).toEqual(['compact_agent']);
      expect(changed).toHaveBeenCalledExactlyOnceWith(B, A);

      // Re-running same migration returns null without writing or notifying.
      changed.mockClear();
      expect(await runConnectionMigration('mig-1', [dirAB], () => true)).toBeNull();
      expect(changed).not.toHaveBeenCalled();

      // Custom replaceIf replaces matching existing entry and preserves non-matching entries.
      await _forgetConnectionMigrationForTesting('mig-2');
      const second = await runConnectionMigration(
        'mig-2',
        [dirAB, { from: B, to: A, disabledTools: ['read_output'], updatedAt: '2026-01-03T00:00:00.000Z' }],
        (cur) => cur.disabledTools.includes('send_file'),
      );
      expect(second).toEqual([dirAB]);
      expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['clear_agent']);
      expect(getConnectionDirection(B, A)?.disabledTools).toEqual(['compact_agent']);
      expect(changed).toHaveBeenCalledExactlyOnceWith(A, B);
    } finally {
      unsub();
    }
  });
});
