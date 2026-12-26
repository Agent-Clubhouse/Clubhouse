import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetworkProjectRef } from '../../shared/project-links';
import type { SatelliteConnection, SatelliteSnapshot } from '../../shared/types';
import {
  linkedAgents, linkedProjectCopies, previewLinkedAgents, projectsExplicitlyLinked, verifyCopy, watchLinkedAgents,
} from './group-project-linked-agents';

const fx = vi.hoisted(() => ({
  groups: vi.fn<() => NetworkProjectRef[][]>(),
  getSatellites: vi.fn<() => SatelliteConnection[]>(),
  onChange: vi.fn<(listener: (change: { recordsChanged: boolean }) => void) => () => void>(),
  onSnapshot: vi.fn<(listener: () => void) => () => void>(),
  log: vi.fn(),
}));
vi.mock('./project-links-store', () => ({ projectLinksStore: () => ({ groups: fx.groups, onChange: fx.onChange }) }));
vi.mock('./annex-client', () => ({ getSatellites: fx.getSatellites, onSatelliteSnapshot: fx.onSnapshot }));
vi.mock('./log-service', () => ({ appLog: fx.log }));

const home = { machine: 'home', projectId: 'local' };
const copy = { machine: 'aa', projectId: 'remote' };
const other = { machine: 'bb', projectId: 'second' };
const scope = { level: 'project', projectId: 'local', reach: 'network' } as const;
const member = (machine: string) => machine === 'aa';
const durable = { id: 'd', name: 'Builder' };
const project = { id: 'remote', name: 'atlas', displayName: 'Atlas', path: '' };
const expected = {
  agentId: 'd@aa', name: 'Builder', kind: 'durable', projectId: 'remote', projectName: 'Atlas on Laptop',
};
const empty = { copies: [], agents: [], available: [], unknown: [] } as const;

// Satellite snapshots cross a wire. Keep malformed inventory fixtures local to this boundary.
function inventory(rows: unknown[], changes: Record<string, unknown> = {}): SatelliteSnapshot {
  return {
    machine: { name: 'Desk', fingerprint: 'aa' }, projects: [project],
    agents: { remote: rows as SatelliteSnapshot['agents'][string] }, quickAgents: { remote: [{ id: 'quick', name: 'Quick' }] },
    theme: null, orchestrators: [], pendingPermissions: [], lastSeq: 1, ...changes,
  };
}

function satellite(changes: Partial<SatelliteConnection> = {}): SatelliteConnection {
  return {
    id: 'sat', alias: 'Laptop', fingerprint: 'AA', state: 'connected', snapshot: inventory([durable]),
    icon: '', color: '', host: 'example.local', mainPort: 1, pairingPort: 2, lastError: null, ...changes,
  };
}

function labSatellite() {
  const snapshot = inventory([], {
    machine: { name: 'Lab', fingerprint: 'bb' }, projects: [{ id: 'second', name: 'Source' }],
    agents: { second: [durable] },
  });
  return satellite({ id: 'lab', fingerprint: 'BB', alias: 'Lab', snapshot });
}

beforeEach(() => {
  fx.groups.mockReturnValue([[home, copy]]);
  fx.getSatellites.mockReturnValue([satellite()]);
});
afterEach(() => { vi.resetAllMocks(); });

describe('explicit copy lookup', () => {
  it('matches both coordinates at both ends, excludes this machine and preserves group order', () => {
    fx.groups.mockReturnValue([
      [{ ...home, machine: 'cc' }, { ...home, projectId: 'different' }],
      [other, home, copy],
    ]);
    expect(linkedProjectCopies('home', 'local')).toEqual([other, copy]);
    expect(linkedProjectCopies('home', 'missing')).toEqual([]);
    expect(projectsExplicitlyLinked('home', 'local', 'aa', 'remote')).toBe(true);
    expect(projectsExplicitlyLinked('home', 'local', 'aa', 'second')).toBe(false);
    expect(projectsExplicitlyLinked('home', 'local', 'home', 'local')).toBe(false);
  });

  it('does not read links without a local identity', () => {
    expect(linkedProjectCopies(null, 'local')).toEqual([]);
    expect(fx.groups).not.toHaveBeenCalled();
  });
});

describe('verifyCopy', () => {
  it('uses the matching fingerprint and project, accepting empty complete inventory', () => {
    const snapshot = inventory([], {
      projects: [null, { id: 'other' }, project], snapshotTruncated: { omitted: ['canvasState'] },
    });
    const sat = satellite({ alias: '', snapshot });
    const result = verifyCopy(copy, [satellite({ fingerprint: 'bb' }), sat], member);
    expect(result).toMatchObject({ verified: true, name: 'Atlas on Desk', machineName: 'Desk', project, sat, snapshot });
  });

  it('keeps unavailable copies unknown even when an old inventory looks complete', () => {
    for (const changes of [
      { snapshotUnavailable: true }, { snapshot: null },
      { snapshot: inventory([durable], { projects: [{ id: 'wrong', repoKey: 'atlas' }] }) },
      { snapshot: inventory([], { agents: { wrong: [] } }) },
      { snapshot: inventory([], { agents: { remote: {} } }) },
    ]) {
      expect(verifyCopy(copy, [satellite(changes)], member)).toMatchObject({
        verified: false, reason: 'The project and agent list has not synced yet.',
      });
    }
  });

  it.each(['agents', 'projects'])('rejects retained %s with a truncation reason before membership', field => {
    const snapshot = inventory([durable], { snapshotTruncated: { omitted: ['canvasState', field] } });
    for (const allowed of [true, false]) {
      expect(verifyCopy(copy, [satellite({ snapshot })], () => allowed)).toMatchObject({
        verified: false, reason: 'The project or agent list is too long to sync completely.',
      });
    }
  });

  it('distinguishes a missing satellite from a connected non-member', () => {
    expect(verifyCopy(copy, [], member)).toMatchObject({
      verified: false, name: 'Linked project on a linked computer', reason: 'a linked computer is offline.',
    });
    expect(verifyCopy(copy, [satellite()], () => false)).toMatchObject({
      verified: false, name: 'Atlas on Laptop', reason: 'Laptop is not a member of your network.',
    });
  });
});

const mixed = [
  null, 'bad', { id: 1, name: 'bad' }, { id: 'bad', name: 2 }, { ...durable, kind: 'quick' },
  { ...durable, disposedAt: '2026-01-01' }, durable, { id: 'h', name: 'Child', parentAgentId: 'd' },
  { id: 'h2', name: 'Helper', kind: 'helper' }, { id: 'e', name: 'Editor', kind: 'durable' },
];

describe('linked membership', () => {
  it('skips the satellite inventory outside a linked network project', async () => {
    for (const candidate of [undefined, { ...scope, reach: 'local' }, { level: 'app', reach: 'network' }] as const) {
      expect(await linkedAgents(candidate, 'home', member)).toEqual(empty);
    }
    expect(fx.groups).not.toHaveBeenCalled();
    fx.groups.mockReturnValue([]);
    expect(await previewLinkedAgents(scope, 'home', member)).toEqual({ ...empty, lastSeen: [] });
    expect(fx.getSatellites).not.toHaveBeenCalled();
  });

  it('automatically joins verified durables only and reserves both kinds of helper for explicit selection', async () => {
    fx.groups.mockReturnValue([[home, copy, other]]);
    fx.getSatellites.mockReturnValue([satellite({ snapshot: inventory(mixed) }), labSatellite()]);
    const first = { ...expected, machine: 'aa' };
    const last = { ...first, agentId: 'e@aa', name: 'Editor' };
    expect(await linkedAgents(scope, 'home', member)).toStrictEqual({
      copies: [copy, other],
      agents: [{ ...first, via: 'auto' }, { ...last, via: 'auto' }],
      available: [
        { ...first, via: 'explicit' },
        { ...first, via: 'explicit', kind: 'helper', agentId: 'h@aa', name: 'Child' },
        { ...first, via: 'explicit', kind: 'helper', agentId: 'h2@aa', name: 'Helper' },
        { ...last, via: 'explicit' },
      ],
      unknown: [{ projectId: 'bb/second', name: 'Source on Lab', reason: 'Lab is not a member of your network.' }],
    });
  });

  it('keeps equal agent IDs distinct in link order and excludes verified members from last seen', async () => {
    fx.groups.mockReturnValue([[home, other, copy]]);
    fx.getSatellites.mockReturnValue([satellite(), labSatellite()]);
    const preview = await previewLinkedAgents(scope, 'home', () => true);
    expect(preview.agents).toStrictEqual([
      { ...expected, agentId: 'd@bb', machine: 'bb', projectId: 'second', projectName: 'Source on Lab', via: 'auto' },
      { ...expected, machine: 'aa', via: 'auto' },
    ]);
    expect(preview.lastSeen).toEqual([]);
  });

  it('keeps a truncated inventory unknown and out of both membership lists', async () => {
    const snapshot = inventory([durable], { snapshotTruncated: { omitted: ['agents'] } });
    fx.getSatellites.mockReturnValue([satellite({ snapshot })]);
    expect(await linkedAgents(scope, 'home', member)).toStrictEqual({
      copies: [copy], agents: [], available: [],
      unknown: [{
        projectId: 'aa/remote', name: 'Atlas on Laptop', reason: 'The project or agent list is too long to sync completely.',
      }],
    });
  });

  it('ignores malformed cached lists when previewing a disconnected member', async () => {
    const snapshot = inventory([], { agents: { remote: { d: durable } } });
    fx.getSatellites.mockReturnValue([satellite({ state: 'disconnected', snapshot })]);
    expect((await previewLinkedAgents(scope, 'home', member)).lastSeen).toEqual([]);
  });

  it('shows only saved durable rows for an offline member, without admitting them', async () => {
    fx.getSatellites.mockReturnValue([satellite({ state: 'disconnected', snapshot: inventory(mixed) })]);
    const first = { ...expected, via: 'auto', machineName: 'Laptop' };
    expect(await previewLinkedAgents(scope, 'home', member)).toStrictEqual({
      copies: [copy], agents: [], available: [],
      unknown: [{ projectId: 'aa/remote', name: 'Atlas on Laptop', reason: 'Laptop is offline.' }],
      lastSeen: [first, { ...first, agentId: 'e@aa', name: 'Editor' }],
    });
    expect((await previewLinkedAgents(scope, 'home', () => false)).lastSeen).toEqual([]);
  });
});

describe('watchLinkedAgents', () => {
  it('responds to changed link records and snapshots and unsubscribes both', async () => {
    const changed = vi.fn(), offLinks = vi.fn(), offSnapshot = vi.fn();
    fx.onChange.mockReturnValue(offLinks);
    fx.onSnapshot.mockReturnValue(offSnapshot);
    const stop = watchLinkedAgents(changed);
    await vi.dynamicImportSettled();
    const [onChange] = fx.onChange.mock.calls[0];
    onChange({ recordsChanged: false });
    expect(changed).not.toHaveBeenCalled();
    onChange({ recordsChanged: true });
    fx.onSnapshot.mock.calls[0][0]();
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    expect(offLinks).toHaveBeenCalledOnce();
    expect(offSnapshot).toHaveBeenCalledOnce();
  });

  it('warns on failed snapshot subscription and keeps the link watcher usable', async () => {
    const changed = vi.fn(), offLinks = vi.fn();
    fx.onChange.mockReturnValue(offLinks);
    fx.onSnapshot.mockImplementation(() => { throw new Error('offline'); });
    const stop = watchLinkedAgents(changed);
    await vi.dynamicImportSettled();
    expect(fx.log).toHaveBeenCalledWith('core:group-project', 'warn', 'Could not watch linked agent inventories', {
      meta: { error: 'Error: offline' },
    });
    fx.onChange.mock.calls[0][0]({ recordsChanged: true });
    expect(changed).toHaveBeenCalledOnce();
    stop();
    expect(offLinks).toHaveBeenCalledOnce();
  });

  it('does not install a late snapshot listener after immediate disposal', async () => {
    fx.onChange.mockReturnValue(vi.fn());
    watchLinkedAgents(vi.fn())();
    await vi.dynamicImportSettled();
    expect(fx.onSnapshot).not.toHaveBeenCalled();
  });
});
