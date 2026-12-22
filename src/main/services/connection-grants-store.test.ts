import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ base: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.base } }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => [] } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import {
  putConnectionDirection, fillConnectionTools, getConnectionDirection, linkCardDirections, linkConnectionDirections, removeCardDirection, onConnectionGrantsChanged,
  setConnectionTools, setConnectionLink, updateAgentNetworkLinks, _setConnectionGrantsVersionForTesting,
  listAllConnectionDirections, listConnectionDirections, listLinkedDirections, removeConnectionDirections,
} from './connection-grants-store';
import * as shared from '../../shared/connection-grants';
import { resetAllSettingsStoresForTests, setSettingsStoreAuditor } from './settings-store';
import { appLog } from './log-service';

const A = { agentId: 'a' };
const B = { agentId: 'b' };
const Z = { agentId: 'z' };
const grantsPath = () => path.join(state.base, 'connection-grants.json');
const readGrants = () => JSON.parse(fs.readFileSync(grantsPath(), 'utf-8')) as { directions: unknown[] };

beforeEach(() => {
  state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-grants-store-'));
  resetAllSettingsStoresForTests();
});

afterEach(() => {
  setSettingsStoreAuditor(null);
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
    await expect(linkConnectionDirections([{ from: A, to: B }])).rejects.toThrow('directions');
    expect(fs.readFileSync(grantsPath(), 'utf-8')).toBe(raw);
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
  });

  it('sees every change at once: saved, removed, rolled back and reloaded', async () => {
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
    expect(during[0]).toEqual(['read_output']);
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
